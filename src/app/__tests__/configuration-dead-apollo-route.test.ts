// cinatra#4519. The old Apollo address under configuration redirected to an
// address that answers not found: the Apollo connector ships no settings page.
// The redirect route and the shell title for the two addresses were removed.
//
// Scope: the shell titles for connector addresses under `apps` and `llm`.
// Whether such an address leads to a page is not read from the source text. The
// real route runs for a person who may see every page (the session gate and the
// connector policy are stubbed), with `redirect` and `notFound` recorded.
//
// The routes named after one connector under `apps` were removed after it: one
// slug route serves every old address there. So no route folder under the two
// roots names a connector, and the shell names no connector address at all.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isValidElement, type ReactElement } from "react";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import LlmSlugRoute from "@/app/configuration/llm/[apiSlug]/page";

const answers = vi.hoisted(() => {
  class Redirected extends Error {
    constructor(readonly to: string) {
      super(`redirect to ${to}`);
    }
  }
  class NotFound extends Error {}
  return { Redirected, NotFound };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: async () => ({}),
  getActorContext: async () => null,
}));
vi.mock("@/lib/connector-policy", () => ({
  enforceConnectorPolicy: () => ({ allowed: true }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new answers.Redirected(to);
  },
  notFound: () => {
    throw new answers.NotFound();
  },
}));

const APP_DIR = resolve(__dirname, "..");

// An address one step under one of the two roots named after connectors.
const CONNECTOR_ADDRESS = /^\/configuration\/(?:llm|apps)\/[^/]+$/;

// Runs the route that serves an address under `apps`: its own page, else the
// slug route.
async function runAppsRoute(address: string, searchParams: Record<string, string | string[]> = {}) {
  const own = resolve(APP_DIR, `.${address}`, "page.tsx");
  const file = existsSync(own) ? own : resolve(APP_DIR, "configuration/apps/[apiSlug]/page.tsx");
  const { default: Route } = await import(/* @vite-ignore */ file);
  return Route({
    params: Promise.resolve({ apiSlug: address.split("/")[3] }),
    searchParams: Promise.resolve(searchParams),
  });
}

// Whether a connector address leads to a page. An `apps` route is run, because it
// may only redirect. An `llm` address is served by its own `page.tsx`, else by
// the slug route. A redirect to another connector address is followed; a
// redirect to anywhere else is taken as live.
async function leadsToAPage(address: string): Promise<boolean> {
  const isAppsAddress = address.startsWith("/configuration/apps/");
  if (!isAppsAddress && existsSync(resolve(APP_DIR, `.${address}`, "page.tsx"))) return true;

  let answered: unknown;
  try {
    answered = isAppsAddress
      ? await runAppsRoute(address)
      : await LlmSlugRoute({
          params: Promise.resolve({ apiSlug: address.split("/")[3] }),
          searchParams: Promise.resolve({}),
        });
    // The registry answers with a page component, which may itself redirect or
    // answer not found when it runs.
    if (isValidElement(answered) && typeof answered.type === "function") {
      const element = answered as ReactElement<object>;
      await (element.type as (props: object) => unknown)(element.props);
    }
  } catch (error) {
    if (error instanceof answers.NotFound) return false;
    if (error instanceof answers.Redirected) {
      const target = error.to.split("?")[0];
      return CONNECTOR_ADDRESS.test(target) ? leadsToAPage(target) : true;
    }
    // A page component that fails for another reason is still a page. A failure
    // of the route itself is a failure of this test.
    if (answered === undefined) throw error;
  }
  return true;
}

// The path of an address: no query, no fragment, no slash at the end (a prefix
// match on a subtree ends in one).
function pathOf(address: string): string {
  return address.split(/[?#]/)[0].replace(/\/$/, "");
}

function shellSource(): ts.SourceFile {
  const file = resolve(APP_DIR, "..", "components/app-shell.tsx");
  return ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

// The path of every connector address written as a string anywhere in a file.
function connectorAddresses(source: ts.SourceFile): string[] {
  const found = new Set<string>();
  const walk = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) {
      const path = pathOf(node.text);
      if (CONNECTOR_ADDRESS.test(path)) found.add(path);
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return [...found];
}

// Every /configuration path the shell's title list matches on: a string written
// in the list, or in a constant of the same file that the list uses.
function titlePaths(): string[] {
  const source = shellSource();
  const constants = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer) constants.set(name.text, initializer);
    }
  }
  const paths = new Set<string>();
  const seen = new Set<ts.Node>();
  const walk = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && node.text.startsWith("/configuration/")) {
      paths.add(pathOf(node.text));
    }
    const constant = ts.isIdentifier(node) ? constants.get(node.text) : undefined;
    if (constant && !seen.has(constant)) {
      seen.add(constant);
      walk(constant);
    }
    ts.forEachChild(node, walk);
  };
  const list = constants.get("pageHeaders");
  if (!list) throw new Error("the shell has no pageHeaders list");
  walk(list);
  return [...paths];
}

describe("configuration: the dead Apollo addresses stay removed", () => {
  it("has no route folder for the old Apollo address", () => {
    expect(existsSync(resolve(APP_DIR, "configuration/apps/apollo"))).toBe(false);
  });

  it("tells a connector address that leads to a page from one that does not", async () => {
    await expect(leadsToAPage("/configuration/llm/initial-setup")).resolves.toBe(true);
    await expect(leadsToAPage("/configuration/llm/no-such-connector")).resolves.toBe(false);
  });

  it("gives a shell title to no connector address that leads to no page", async () => {
    const paths = titlePaths();
    const unserved: string[] = [];
    for (const path of paths.filter((entry) => CONNECTOR_ADDRESS.test(entry))) {
      if (!(await leadsToAPage(path))) unserved.push(path);
    }
    expect(unserved).toEqual([]);
  });
});

describe("configuration: no address is kept for one connector", () => {
  const routeFolders = (root: string) =>
    readdirSync(resolve(APP_DIR, "configuration", root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "__tests__")
      .map((entry) => entry.name);

  // red-first-expect: a route folder names one connector
  it("has only the slug route under apps", () => {
    expect(routeFolders("apps"), "a route folder names one connector").toEqual(["[apiSlug]"]);
  });

  it("has only the slug route under llm", () => {
    expect(routeFolders("llm"), "a route folder names one connector").toEqual(["[apiSlug]"]);
  });

  // `initial-setup` is a step of the setup wizard, not a connector.
  const namesAConnector = (path: string) => !path.endsWith("/initial-setup");

  // red-first-expect: the shell names a connector address
  it("names no connector address in the shell", () => {
    const named = connectorAddresses(shellSource()).filter(namesAConnector);
    expect(named, "the shell names a connector address").toEqual([]);
  });

  it.each([
    ["/configuration/apps/some-connector", ["/configuration/apps/some-connector"]],
    ["/configuration/apps/some-connector/", ["/configuration/apps/some-connector"]],
    ["/configuration/apps/some-connector?returnTo=/setup", ["/configuration/apps/some-connector"]],
    ["/configuration/llm/some-connector#keys/first", ["/configuration/llm/some-connector"]],
    ["/configuration/llm/initial-setup", []],
    ["/configuration/apps/initial-setup?from=/setup", []],
    ["/configuration/llm?modal=some-connector", []],
  ])("reads the path of the address %s", (address, named) => {
    const source = ts.createSourceFile(
      "sample.tsx",
      `const href = ${JSON.stringify(address)};`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    expect(connectorAddresses(source).filter(namesAConnector)).toEqual(named);
  });

  // red-first-expect: Cannot find module
  it("sends an old apps address to the same slug under llm, with its query", async () => {
    await expect(
      runAppsRoute("/configuration/apps/some-connector", { tab: "a", id: ["1", "2"] }),
    ).rejects.toMatchObject({ to: "/configuration/llm/some-connector?tab=a&id=1&id=2" });
    await expect(runAppsRoute("/configuration/apps/some-connector")).rejects.toMatchObject({
      to: "/configuration/llm/some-connector",
    });
  });

  // red-first-expect: Cannot find module
  it("leads an old apps address where the llm address leads", async () => {
    await expect(leadsToAPage("/configuration/apps/initial-setup")).resolves.toBe(true);
    await expect(leadsToAPage("/configuration/apps/no-such-connector")).resolves.toBe(false);
  });
});
