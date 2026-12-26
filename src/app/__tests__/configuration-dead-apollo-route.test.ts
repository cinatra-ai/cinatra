// cinatra#4519. The old Apollo address under configuration redirected to an
// address that answers not found: the Apollo connector ships no settings page.
// The redirect route and the shell title for the two addresses were removed.
//
// Scope: the shell titles for connector addresses under `apps` and `llm`.
// Whether such an address leads to a page is not read from the source text. The
// real route runs for a person who may see every page (the session gate and the
// connector policy are stubbed), with `redirect` and `notFound` recorded.
import { existsSync, readFileSync } from "node:fs";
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

// Whether a connector address leads to a page. An `apps` page is run, because it
// may only redirect. An `llm` address is served by its own `page.tsx`, else by
// the slug route. A redirect to another connector address is followed; a
// redirect to anywhere else is taken as live.
async function leadsToAPage(address: string): Promise<boolean> {
  const file = resolve(APP_DIR, `.${address}`, "page.tsx");
  const isAppsAddress = address.startsWith("/configuration/apps/");
  const hasOwnPage = existsSync(file);
  if (isAppsAddress && !hasOwnPage) return false;
  if (!isAppsAddress && hasOwnPage) return true;

  const Route = isAppsAddress ? (await import(/* @vite-ignore */ file)).default : LlmSlugRoute;
  let answered: unknown;
  try {
    answered = await Route({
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

// Every /configuration path the shell's title list matches on: a string written
// in the list, or in a constant of the same file that the list uses.
function titlePaths(): string[] {
  const file = resolve(APP_DIR, "..", "components/app-shell.tsx");
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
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
      // A prefix match on a subtree ends in a slash.
      paths.add(node.text.replace(/\/$/, ""));
    }
    const constant = ts.isIdentifier(node) ? constants.get(node.text) : undefined;
    if (constant && !seen.has(constant)) {
      seen.add(constant);
      walk(constant);
    }
    ts.forEachChild(node, walk);
  };
  const list = constants.get("pageHeaders");
  if (list) walk(list);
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
    expect(paths.length).toBeGreaterThan(0);
    const unserved: string[] = [];
    for (const path of paths.filter((entry) => CONNECTOR_ADDRESS.test(entry))) {
      if (!(await leadsToAPage(path))) unserved.push(path);
    }
    expect(unserved).toEqual([]);
  });
});
