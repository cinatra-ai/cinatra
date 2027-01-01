// @vitest-environment node
/**
 * The proxy and the request bodies (cinatra#7212).
 *
 * When the proxy runs for an address, Next.js keeps a copy of the request body
 * for it and cuts that copy, WITHOUT an error, at 10 MB. The route handler then
 * reads the cut body. The upload addresses that accept more therefore stand
 * outside the proxy's matcher.
 *
 * The matcher is compared as a whole, so any change to it fails here. This test
 * does NOT find a new route that accepts more than 10 MB; src/proxy.ts says what
 * to do for one. That a route refuses a body above its own limit is tested
 * beside the route.
 *
 * The paragraph above is about the comparisons of the matcher. The last block
 * goes further. For each route file on an address the proxy runs for, it takes
 * the file and the project modules it imports (one level), and fails for a
 * number written there that is above the proxy's limit and a whole number of
 * MiB: a literal, or a product, sum or shift of literals. It reads no names and
 * follows no value, so it does not matter how the number reaches the handler.
 * Not read: a limit in decimal megabytes, one computed at run time or from the
 * environment, one more than one import away.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import bytes from "next/dist/compiled/bytes";
import { defaultConfig } from "next/dist/server/config-shared";
import nextConfigForPhase from "../../../next.config";
import { config, proxy } from "../../proxy";

const LEFT_OUT = ["/api/artifacts/upload", "/api/cli/extensions/submit", "/api/extensions/upload"];

let proxyRunsFor: (address: string) => boolean = () => true;

beforeAll(async () => {
  // Next's testing entry expects the global its own server sets.
  (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;
  const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server");
  proxyRunsFor = (url) => unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
});

describe("request bodies and the proxy (cinatra#7212)", () => {
  it("has exactly this matcher", () => {
    expect(config).toEqual({
      matcher: [
        "/((?!api/artifacts/upload$|api/cli/extensions/submit$|api/extensions/upload$|_next/static|_next/image|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map|txt|xml)$).*)",
      ],
    });
  });

  it.each(LEFT_OUT)("leaves out %s, but not the addresses beside and below it", (address) => {
    expect(proxyRunsFor(address)).toBe(false);
    expect(proxyRunsFor(`${address}?x=1`)).toBe(false);
    expect(proxyRunsFor(`${address}/x`)).toBe(true);
    expect(proxyRunsFor(`${address}s`)).toBe(true);
    expect(proxyRunsFor(`/x${address}`)).toBe(true);
  });

  it.each(["/", "/chat", "/api/projects/x", "/api/cli/agents/import", "/api/artifacts/x/edit"])(
    "runs for %s",
    (address) => {
      expect(proxyRunsFor(address)).toBe(true);
    },
  );

  it.each(LEFT_OUT)("removes no protection from %s: the guard passes it on untouched", async (address) => {
    for (const method of ["GET", "POST"]) {
      const answer = await proxy(new NextRequest(`http://localhost:3000${address}`, { method }));
      expect([method, answer.status, [...answer.headers]]).toEqual([
        method,
        200,
        [["x-middleware-next", "1"]],
      ]);
    }
  });
});

const ROOT = path.resolve(__dirname, "../../..");
const APP = path.join(ROOT, "src/app");
const MIB = 1024 * 1024;

const compilerOptions: ts.CompilerOptions = {
  ...ts.convertCompilerOptionsFromJson(
    ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile).config.compilerOptions,
    ROOT,
  ).options,
  baseUrl: ROOT,
  allowJs: true,
};

/** Numbers that are no limit of a request body, each with its file and why. */
const EXCEPTIONS: { file: string; name: string; value: number; reason: string }[] = [
  {
    file: "src/lib/lifecycle/review-island-byte-serving.ts",
    name: "ISLAND_BYTE_SERVE_MAX_BYTES",
    value: 24 * MIB,
    reason: "the largest artifact body that is served; the route that imports it only answers GET",
  },
];

const parse = (file: string, host: ts.ModuleResolutionHost) =>
  ts.createSourceFile(file, host.readFile(file) ?? "", ts.ScriptTarget.Latest, true);

/** Whether a list of imported or exported names holds types and nothing else. */
const onlyTypes = (names: ts.NamedImportBindings | ts.NamedExportBindings) =>
  (ts.isNamedImports(names) || ts.isNamedExports(names)) &&
  names.elements.length > 0 &&
  names.elements.every((one) => one.isTypeOnly);

/** The project files that a file imports or passes on, type imports aside. */
function importsOf(file: string, host: ts.ModuleResolutionHost): string[] {
  return parse(file, host).statements.flatMap((statement) => {
    let from: ts.Expression | undefined;
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const typesAlone =
        clause?.isTypeOnly || (clause && !clause.name && clause.namedBindings && onlyTypes(clause.namedBindings));
      from = typesAlone ? undefined : statement.moduleSpecifier;
    } else if (ts.isExportDeclaration(statement)) {
      const typesAlone = statement.isTypeOnly || (statement.exportClause && onlyTypes(statement.exportClause));
      from = typesAlone ? undefined : statement.moduleSpecifier;
    }
    if (!from || !ts.isStringLiteral(from)) return [];
    const found = ts.resolveModuleName(from.text, file, compilerOptions, host).resolvedModule?.resolvedFileName;
    return found && !found.includes("node_modules") && !found.endsWith(".d.ts") ? [found] : [];
  });
}

/** The value of a number written out: a literal, or a product, sum or shift of literals. */
function numberWritten(node: ts.Node): number | null {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isParenthesizedExpression(node)) return numberWritten(node.expression);
  if (!ts.isBinaryExpression(node)) return null;
  const left = numberWritten(node.left);
  const right = numberWritten(node.right);
  if (left === null || right === null) return null;
  switch (node.operatorToken.kind) {
    case ts.SyntaxKind.AsteriskToken:
      return left * right;
    case ts.SyntaxKind.PlusToken:
      return left + right;
    case ts.SyntaxKind.LessThanLessThanToken:
      return left << right;
    default:
      return null;
  }
}

/** `name`: what the number is declared as, "" when it stands in no declaration. */
type Written = { file: string; line: number; name: string; value: number };

function declaredAs(node: ts.Node): string {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isVariableDeclaration(at) || ts.isPropertyAssignment(at)) return at.name.getText();
  }
  return "";
}

/** The numbers in a file that are above `limit` and a whole number of MiB. */
function sizesIn(file: string, limit: number, host: ts.ModuleResolutionHost): Written[] {
  const source = parse(file, host);
  const found: Written[] = [];
  const visit = (node: ts.Node): void => {
    const value = numberWritten(node);
    // A number that does not fail may still hold one that does, as `N + 1` does.
    if (value === null || value <= limit || value % MIB !== 0) return void ts.forEachChild(node, visit);
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    found.push({ file, line, name: declaredAs(node), value });
  };
  visit(source);
  return found;
}

/** The numbers in a route file and in the project files it imports, one level. */
const sizesOfRoute = (route: string, limit: number, host: ts.ModuleResolutionHost = ts.sys) =>
  [route, ...new Set(importsOf(route, host))].flatMap((file) => sizesIn(file, limit, host));

/** What fails for a route, one sentence for each number that is not excepted. */
function complaints(route: string, limit: number, excepted = EXCEPTIONS, host: ts.ModuleResolutionHost = ts.sys) {
  const short = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");
  return sizesOfRoute(route, limit, host)
    .filter((one) => !excepted.some((e) => e.file === short(one.file) && e.name === one.name && e.value === one.value))
    .map(
      (one) =>
        `${short(route)}: ${one.value} at ${short(one.file)}:${one.line} is above ${limit}, what the proxy lets through: ` +
        "add the address to the ones the proxy leaves out (src/proxy.ts), or, for a number that is no body limit, " +
        "enter it in EXCEPTIONS in this test with its reason",
    );
}

// A folder whose name starts with "_" is private to Next.js: it holds no route.
const isRouteFile = (file: string) =>
  /(^|[\\/])route\.(ts|tsx|js|jsx)$/.test(file) && !/(^|[\\/])_/.test(file);

/** One address a route file answers: groups dropped, parameters filled in. */
function addressOf(file: string): string {
  const parts = path.relative(APP, path.dirname(file)).split(path.sep);
  return `/${parts.filter((part) => !/^\(.*\)$/.test(part)).map((part) => (part.startsWith("[") ? "x" : part)).join("/")}`;
}

const routeFiles = readdirSync(APP, { recursive: true, encoding: "utf8" })
  .filter(isRouteFile)
  .map((file) => path.join(APP, file));

const sizeInBytes = (size: number | string) => (typeof size === "number" ? size : bytes.parse(size));

describe("declared sizes and the proxy (cinatra#7212)", () => {
  const nextConfig = nextConfigForPhase(PHASE_PRODUCTION_BUILD);
  const limit = sizeInBytes(
    nextConfig.experimental?.proxyClientMaxBodySize ??
      nextConfig.experimental?.middlewareClientMaxBodySize ??
      defaultConfig.experimental.proxyClientMaxBodySize!,
  );

  // red-first-pin: finds the route files on disk and the modules they import
  it("finds the route files on disk and the modules they import", () => {
    const submit = path.join(APP, "api/cli/extensions/submit/route.ts");
    expect(routeFiles).toContain(submit);
    expect(importsOf(submit, ts.sys)).toContain(path.join(ROOT, "src/lib/cli-api/extension-submit.ts"));
  });

  // red-first-pin: has no route that the proxy runs for with a number above the proxy's limit
  it("has no route that the proxy runs for with a number above the proxy's limit", { timeout: 60_000 }, () => {
    const routes = routeFiles.filter((file) => proxyRunsFor(addressOf(file)));
    expect(routes.flatMap((file) => complaints(file, limit))).toEqual([]);
  });

  // red-first-pin: lets a server action take no more than the proxy lets through
  it("lets a server action take no more than the proxy lets through", () => {
    expect(sizeInBytes(nextConfig.experimental?.serverActions?.bodySizeLimit ?? "1mb")).toBeLessThanOrEqual(limit);
  });

  // Each row: a form, the source of a route, and the numbers found above 10 MiB.
  const ROWS: [string, string, number[]][] = [
    ["a plain literal", "const MAX = 52428800;", [52_428_800]],
    ["a literal with separators", "const MAX = 52_428_800;", [52_428_800]],
    ["a product alone", "read(req, 50 * 1024 * 1024);", [52_428_800]],
    ["a sum", "const MAX = 16 * 1024 * 1024 + (4 * 1024 * 1024);", [20_971_520]],
    ["a shift, as written", "const MAX = 50 << 20;", [52_428_800]],
    ["a number in an imported module", 'import { MAX } from "./sizes";', [20_971_520]],
    ["a number in a module passed on", 'export { MAX } from "./sizes";', [20_971_520]],
    ["a type import, which is not read", 'import type { MAX } from "./sizes";', []],
    ["a shift that JavaScript cuts to 32 bits", "const MAX = 4096 << 20;", []],
    ["an import of types alone", 'import { type MAX } from "./sizes";', []],
    ["an export of types alone", 'export { type MAX } from "./sizes";', []],
    ["an import of a type beside a value", 'import { type A, MAX } from "./sizes";', [20_971_520]],
    ["a product with one added to it", "const MAX = 50 * 1024 * 1024 + 1;", [52_428_800]],
    ["a number equal to the limit", "const MAX = 10 * 1024 * 1024;", []],
    ["a large number that is no whole number of MiB", "const DAY = 24 * 60 * 60 * 1000;", []],
  ];
  const ROW_ROUTE = path.join(APP, "api/x-row/route.ts");
  /** A host that holds a row's route and the module beside it. */
  const rowHost = (route: string): ts.ModuleResolutionHost => {
    const texts = new Map([
      [ROW_ROUTE, route],
      [path.join(APP, "api/x-row/sizes.ts"), "export const MAX = 20 * 1024 * 1024;"],
    ]);
    return { fileExists: (file) => texts.has(path.normalize(file)), readFile: (file) => texts.get(path.normalize(file)) };
  };

  // red-first-pin: finds in a plain literal
  // red-first-pin: finds in a literal with separators
  // red-first-pin: finds in a product alone
  // red-first-pin: finds in a sum
  // red-first-pin: finds in a shift that JavaScript cuts to 32 bits
  // red-first-pin: finds in a shift, as written
  // red-first-pin: finds in a number in an imported module
  // red-first-pin: finds in a number in a module passed on
  // red-first-pin: finds in a type import, which is not read
  // red-first-pin: finds in a product with one added to it
  // red-first-pin: finds in an import of types alone
  // red-first-pin: finds in an export of types alone
  // red-first-pin: finds in an import of a type beside a value
  // red-first-pin: finds in a number equal to the limit
  // red-first-pin: finds in a large number that is no whole number of MiB
  it.each(ROWS)("finds in %s", (_form, route, values) => {
    expect(sizesOfRoute(ROW_ROUTE, 10 * MIB, rowHost(route)).map((one) => one.value)).toEqual(values);
  });

  // red-first-pin: says where the number stands and what to do
  it("says where the number stands and what to do", () => {
    const [what] = complaints(ROW_ROUTE, 10 * MIB, [], rowHost('import { MAX } from "./sizes";'));
    expect(what).toContain("src/app/api/x-row/route.ts: 20971520 at src/app/api/x-row/sizes.ts:1 is above 10485760");
    expect(what).toContain("enter it in EXCEPTIONS");
  });

  // red-first-pin: passes an excepted number, and only that one
  it("passes an excepted number, and only that one", () => {
    const source = "const A = 50 * 1024 * 1024; const B = 50 * 1024 * 1024;";
    const own = { file: "src/app/api/x-row/route.ts", name: "A", value: 50 * MIB, reason: "a row" };
    // Which declarations still fail: by the line each stands on.
    const left = (excepted: typeof own) =>
      complaints(ROW_ROUTE, 10 * MIB, [excepted], rowHost(source.replace("; ", ";\n"))).map((what) => what.match(/:(\d+) is/)![1]);
    expect(left(own)).toEqual(["2"]);
    expect(left({ ...own, name: "B" })).toEqual(["1"]);
    expect(left({ ...own, value: 40 * MIB })).toEqual(["1", "2"]);
    expect(left({ ...own, file: "src/app/api/x-row/sizes.ts" })).toEqual(["1", "2"]);
  });

  // red-first-pin: compares with the limit of the proxy that it is given
  it("compares with the limit of the proxy that it is given", () => {
    const host = rowHost("const MAX = 50 * 1024 * 1024;");
    expect(complaints(ROW_ROUTE, 50 * MIB, [], host)).toEqual([]);
    expect(complaints(ROW_ROUTE, 10 * MIB, [], host)).toHaveLength(1);
  });

  // red-first-pin: takes api/example/route.ts for a route file: true
  // red-first-pin: takes api\example\route.tsx for a route file: true
  // red-first-pin: takes route.js for a route file: true
  // red-first-pin: takes api/example/route.jsx for a route file: true
  // red-first-pin: takes api/example/__tests__/route.ts for a route file: false
  // red-first-pin: takes api/example/reroute.ts for a route file: false
  // red-first-pin: takes api/_shared/route.ts for a route file: false
  it.each<[string, boolean]>([
    ["api/example/route.ts", true],
    ["api\\example\\route.tsx", true],
    ["route.js", true],
    ["api/example/route.jsx", true],
    ["api/example/__tests__/route.ts", false],
    ["api/example/reroute.ts", false],
    ["api/_shared/route.ts", false],
  ])("takes %s for a route file: %s", (file, is) => {
    expect(isRouteFile(file)).toBe(is);
  });
});
