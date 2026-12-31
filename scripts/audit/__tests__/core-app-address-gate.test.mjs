import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const GATE = "scripts/audit/core-app-address-gate.mjs";
const LIST = "scripts/audit/core-app-address-gate.recorded.json";
const gateFile = new URL("../core-app-address-gate.mjs", import.meta.url);
// Without the check every case below fails by its own expectation.
const { addresses, configuredParts, isServed, routeParts, runCheck } = existsSync(gateFile)
  ? await import(gateFile.href)
  : Object.fromEntries(["addresses", "configuredParts", "isServed", "routeParts", "runCheck"].map((name) => [name, () => ({ missing: name, lines: [] })]));

const named = (code, file = "src/a.tsx") => {
  const found = addresses(file, code);
  return Array.isArray(found) ? found.map(({ form, name, address }) => `${form} ${name} ${address}`) : found;
};

describe("the lists that are read", () => {
  it.each([
    ["an array", 'const PAGES = ["/a", "/b"];', ["list PAGES /a", "list PAGES /b"]],
    ["an exported array with a type", 'export const PAGES: readonly string[] = ["/a"] as const;', ["list PAGES /a"]],
    ["a set", 'const PAGES = new Set<string>(["/a"]);', ["list PAGES /a"]],
    ["a frozen array", 'const PAGES = Object.freeze(["/a"] as const);', ["list PAGES /a"]],
    ["the texts beside a name, a spread and a template", "const PAGES = [\"/a\", OTHER, ...MORE, `/b/${id}`, `/c`];", ["list PAGES /a", "list PAGES /c"]],
    ["route names joined by a bar", 'const APP_ROUTES = "a|b-c|/d/e";', ["list APP_ROUTES /a", "list APP_ROUTES /b-c", "list APP_ROUTES /d/e"]],
    ["the links of objects in an array", 'function f() { return [{ label: "A", href: "/a?tab=x" }, { "url": "/b" }]; }', ["link href /a?tab=x", "link url /b"]],
    ["links in a nested array", 'const NAV = [{ href: "/a", links: [{ href: "/a#x" }] }];', ["link href /a", "link href /a#x"]],
  ])("reads %s", (_, code, expected) => {
    expect(named(code)).toEqual(expected);
  });

  it.each([
    ["an array that holds other texts too", 'const PREFIXES = ["/", "https://example.com"];'],
    ["an array with a computed element", 'const candidates = [join(root, "bin"), "/app/bin"];'],
    ["an outside address", 'const HOSTS = ["//example.com/a"]; const NAV = [{ href: "https://example.com" }];'],
    ["names joined by a bar in a constant of another kind", 'const VERBS = "a|b"; const ROUTE_METHODS = "GET|POST"; const OPENROUTER_MODELS = "a|b";'],
    ["an array inside a function (next stage)", 'function f() { const PAGES = ["/a"]; }'],
    ["an array inside an object (next stage)", 'const PAGES = { all: ["/a"] };'],
    ["an object outside an array (next stage)", 'const page = { href: "/a" };'],
    ["another property (next stage)", 'const NAV = [{ prefix: "/a" }];'],
    ["bare names in an array (next stage)", 'const ROUTES = ["a", "b"];'],
    ["a comment", '// const PAGES = ["/a"];'],
  ])("does not read %s", (_, code) => {
    expect(named(code)).toEqual([]);
  });
});

describe("the addresses that are served", () => {
  it.each([
    ["src/app/page.tsx", []],
    ["src/app/(main)/a/@side/page.tsx", [{ text: "a" }]],
    ["src/app/a/[id]/route.ts", [{ text: "a" }, { any: "one" }]],
    ["src/app/a/[...rest]/page.tsx", [{ text: "a" }, { any: "some" }]],
    ["src/app/a/[[...rest]]/page.tsx", [{ text: "a" }, { any: "all" }]],
    ["src/app/_parts/page.tsx", null],
    ["src/app/a/(.)b/page.tsx", null],
  ])("reads %s", (file, parts) => {
    expect(routeParts(file)).toEqual(parts);
  });

  it("reads the redirects of the configuration, and names a source it cannot read", () => {
    const config = (source) => `export default { async redirects() { return [{ source: ${source}, destination: "/x" }]; }, headers: () => [{ source: "/(.*)" }] };`;
    expect(configuredParts(config('"/old/:id/:rest*"'))).toEqual([[{ text: "old" }, { any: "one" }, { any: "all" }]]);
    const problem = (source) => { try { return configuredParts(config(source)); } catch (error) { return error.message; } };
    expect(problem('"/old/:id(\\\\d+)"')).toBe("next.config.ts: cannot read the source /old/:id(\\d+)");
    expect(problem("OLD")).toBe("next.config.ts: cannot read the source OLD");
    expect(problem('"/old" }, ...MORE, { source: "/b"')).toBe("next.config.ts: cannot read the redirects in MORE");
    expect(configuredParts(config('"/old" }, ...(on ? [{ source: "/more" }] : []), { source: "/b"'))).toEqual([[{ text: "old" }], [{ text: "more" }], [{ text: "b" }]]);
  });

  // Each form of a redirect is read as the framework reads it, or it fails by name.
  it.each([
    ["an optional parameter", 'redirects() { return [{ source: "/old/:id?" }]; }', "the source /old/:id?"],
    ["an optional parameter before a fixed segment", 'redirects() { return [{ source: "/old/:id?/end" }]; }', "the source /old/:id?/end"],
    ["an optional group", 'redirects() { return [{ source: "/old{/:id}?" }]; }', "the source /old{/:id}?"],
    ["a repeated parameter before a fixed segment", 'redirects() { return [{ source: "/old/:rest*/end" }]; }', "the source /old/:rest*/end"],
    ["a needed repeated parameter before a fixed segment", 'redirects() { return [{ source: "/old/:rest+/end" }]; }', "the source /old/:rest+/end"],
    ["a source held in a name of its own", 'redirects() { return [{ source, destination: "/a" }]; }', "the source source"],
    ["a function that gives a name", "redirects: async () => MORE", "the redirects in MORE"],
    ["a function that gives a call", "redirects: () => more()", "the redirects in more()"],
    ["a returned name", "redirects() { return MORE; }", "the redirects in MORE"],
    ["the choice between a name and an array", "redirects() { return on ? MORE : []; }", "the redirects in MORE"],
    ["a spread name inside a choice", "redirects() { return [...(on ? MORE : [])]; }", "the redirects in MORE"],
    ["an awaited call", "async redirects() { return [...(await more())]; }", "the redirects in more()"],
    ["redirects given by a name", "redirects: MORE", "the redirects in MORE"],
    ["redirects given by their own name", "redirects", "the redirects in redirects"],
    ["a name as an entry", "redirects() { return [FIRST]; }", "the redirects in FIRST"],
  ])("fails by name on %s", (_, member, problem) => {
    let read;
    try { read = configuredParts(`export default { ${member} };`); } catch (error) { read = error.message; }
    expect(read).toBe(`next.config.ts: cannot read ${problem}`);
  });

  it.each([
    ["a function that gives an array", 'redirects: async () => [{ source: "/old" }]'],
    ["a quoted key", 'redirects() { return [{ "source": "/old" }]; }'],
    ["an entry that spreads conditions of its own", 'redirects() { return [{ source: "/old", has: [...HOSTS] }]; }'],
    ["the parts of a rewrite", 'rewrites() { return { beforeFiles: [{ source: "/old" }], afterFiles: [] }; }'],
  ])("reads %s", (_, member) => {
    let read;
    try { read = configuredParts(`export default { ${member} };`); } catch (error) { read = error.message; }
    expect(read).toEqual([[{ text: "old" }]]);
  });

  const served = [
    [], [{ text: "campaigns" }, { any: "one" }], [{ text: "setup" }, { text: "key" }],
    [{ text: "skills" }, { any: "all" }], [{ text: "auth" }, { any: "some" }],
  ];
  // address, served as a link, served as an entry of a list (which may name the start of an address)
  it.each([
    ["/", true, true],
    ["/setup/key", true, true],
    ["/setup/key/", true, true],
    ["/setup/key?tab=a#b", true, true],
    ["/campaigns/1", true, true],
    ["/skills", true, true],
    ["/skills/a/b", true, true],
    ["/auth/a/b", true, true],
    ["/_next/static", true, true],
    ["/campaigns", false, true],
    ["/setup", false, true],
    ["/setup/", false, true],
    ["/auth", false, true],
    ["/setup/*", false, true],
    ["/setup/:path*", false, true],
    ["/camp", false, false],
    ["/campaigns-old/1", false, false],
    ["/set", false, false],
    ["/setup/ke", false, false],
    ["/setup/key/more", false, false],
    ["/campaigns/1/more", false, false],
    ["/gone/*", false, false],
    ["/gone", false, false],
  ])("%s: as a link %s, in a list %s", (address, link, list) => {
    expect(isServed(address, served)).toBe(link);
    expect(isServed(address, served, { start: true })).toBe(list);
  });
});

const entry = { file: "src/list.ts", name: "PAGES", address: "/gone", issue: "cinatra#1", reason: "The page is gone." };
const list = (entries = [], notAppAddresses = [], stage = 1) => ({ stage, entries, notAppAddresses });
const TEST_ONLY = "scripts/audit/capability-lookup-gate.recorded.json";
const app = {
  [GATE]: "",
  [TEST_ONLY]: { stage: 1, wrappers: [], entries: [], testOnly: [{ file: "packages/x/src/conformance-entry.ts", reason: "Only tests import it." }] },
  "next.config.ts": 'export default { async redirects() { return [{ source: "/old", destination: "/a" }]; } };',
  "src/app/a/page.tsx": "", "src/app/b/[id]/route.ts": "", "src/app/favicon.ico": "x", "src/app/robots.ts": "", "public/logo.svg": "x",
};

function check(files, { head = list(), base = { [LIST]: head }, uncommitted = {} } = {}) {
  const repo = makeFloorRepo({ base, head: { ...app, [LIST]: head, ...files } });
  try {
    for (const [file, text] of Object.entries(uncommitted)) writeFileSync(join(repo.root, file), text);
    return runCheck({ repoRoot: repo.root, env: PULL_REQUEST_RUN });
  } finally {
    repo.cleanup();
  }
}

function passes(...args) {
  const { ok, lines } = check(...args);
  expect(ok, lines.join("\n")).toBe(true);
}

function refuses(reason, ...args) {
  const { ok, lines } = check(...args);
  expect(ok).toBe(false);
  expect(lines.join("\n")).toContain(reason);
}

const pages = (...texts) => ({ "src/list.ts": `export const PAGES = ${JSON.stringify(texts)};` });

describe("the check on a tree", () => {
  it("passes a page, a route, the start of a route, a redirect and a file", () => {
    passes(pages("/a", "/b/1", "/b", "/old", "/favicon.ico", "/robots.txt", "/logo.svg"));
  });

  it("passes the framework's own files in the root of the app", () => {
    const files = { "src/app/icon.tsx": "", "src/app/icon1.png": "x", "src/app/opengraph-image.tsx": "", "src/app/sitemap.tsx": "" };
    passes({ ...files, ...pages("/icon", "/icon1.png", "/opengraph-image", "/sitemap.xml") });
    refuses("PAGES names /icon.tsx", { ...files, ...pages("/icon.tsx") });
    refuses("PAGES names /sitemap.xml", pages("/sitemap.xml"));
  });

  it("passes a folder of public files as the start in a list, and not as a link", () => {
    const files = { "public/r/button.json": "{}" };
    passes({ ...files, ...pages("/r", "/r/", "/r/*", "/r/button.json"), "src/nav.ts": 'const nav = [{ href: "/r/button.json" }];' });
    refuses("PAGES names /r/but", { ...files, ...pages("/r/but") });
    refuses("PAGES names /gone/*", { ...files, ...pages("/gone/*") });
    refuses("href names /r", { ...files, "src/nav.ts": 'const nav = [{ href: "/r" }];' });
  });

  // Every way an address is served without a page of its own name: the bare address, one segment
  // below it, and the bare address with a closing slash, each as a link and as an entry of a list.
  const served = {
    "next.config.ts": 'export default { async redirects() { return [{ source: "/any/:rest*", destination: "/a" }, { source: "/some/:rest+", destination: "/a" }]; } };',
    "src/app/docs/[...rest]/page.tsx": "", "src/app/skills/[[...rest]]/page.tsx": "", "src/app/icon.tsx": "", "public/r/button.json": "{}",
  };
  it.each([
    ["the framework's own addresses", "/_next", "static", { link: [false, true, false], list: [true, true, true] }],
    ["a folder of public files", "/r", "button.json", { link: [false, true, false], list: [true, true, true] }],
    ["a file of the framework", "/icon", "x", { link: [true, false, true], list: [true, false, true] }],
    ["a page for one segment", "/b", "x", { link: [false, true, false], list: [true, true, true] }],
    ["a page for one or more segments", "/docs", "x", { link: [false, true, false], list: [true, true, true] }],
    ["a page for any segments", "/skills", "x", { link: [true, true, true], list: [true, true, true] }],
    ["a redirect for one or more segments", "/some", "x", { link: [false, true, false], list: [true, true, true] }],
    ["a redirect for any segments", "/any", "x", { link: [true, true, true], list: [true, true, true] }],
  ].flatMap(([what, bare, below, expected]) => ["link", "list"].flatMap((position) =>
    [bare, `${bare}/${below}`, `${bare}/`].map((address, index) => [what, address, position, expected[position][index]]))),
  )("%s: %s as a %s is served: %s", (_, address, position, expected) => {
    const file = position === "link" ? { "src/list.ts": `const nav = [{ href: ${JSON.stringify(address)} }];` } : pages(address);
    const { ok, lines } = check({ ...served, ...file });
    expect(ok, lines.join("\n")).toBe(expected);
    if (!expected) expect(lines.join("\n")).toContain(` names ${address}, and the app has no page, route or redirect there`);
  });

  it.each([
    ["an array", pages("/a", "/gone"), "src/list.ts:1: PAGES names /gone"],
    ["joined names", { "packages/x/src/list.ts": '\nconst APP_ROUTES = "a|gone";' }, "packages/x/src/list.ts:2: APP_ROUTES names /gone"],
    ["a link", { "src/app/a/page.tsx": 'const nav = [{ href: "/a" }, { href: "/gone?x=1" }];' }, "src/app/a/page.tsx:1: href names /gone?x=1"],
    ["a link to the start of a route", { "src/nav.ts": 'const nav = [{ href: "/b" }];' }, "src/nav.ts:1: href names /b"],
    ["a generated list", { "src/lib/generated/paths.ts": 'export const PATHS = ["/gone"];' }, "src/lib/generated/paths.ts:1: PATHS names /gone"],
  ])("fails on a made-up dead address in %s", (_, files, reason) => {
    refuses(reason, files);
  });

  it("reads a generated list as the commit holds it, whatever a run with fewer extensions wrote", () => {
    const file = "src/lib/generated/paths.ts";
    const files = { [file]: 'export const PATHS = ["/gone"];' };
    passes(files, { head: list([{ ...entry, file, name: "PATHS" }]), uncommitted: { [file]: "export const PATHS = [];" } });
  });

  // One row for each kind of file that the sibling checks of core leave out.
  it.each([
    ["a test", "src/a.test.ts"], ["a spec", "src/a.spec.tsx"], ["a mock file", "src/a.mock.ts"], ["a fixture file", "src/a.fixture.ts"],
    ["a story", "src/a.stories.tsx"], ["a test configuration", "packages/x/vitest.config.ts"],
    ["a declaration", "src/a.d.ts"], ["a module declaration", "src/a.d.mts"],
    ...["__tests__", "__mocks__", "__fixtures__", "__stubs__", "__snapshots__", "test", "tests", "testing", "mock", "mocks", "fixture",
      "fixtures", "test-support", "e2e", "dist", "build", "coverage", "node_modules"].map((folder) => [`the folder ${folder}`, `packages/x/src/${folder}/a.ts`]),
    ["a page in a test double folder", "src/app/__tests__/page.tsx"],
    ["a fixtures module", "packages/x/src/fixtures.ts"], ["a conformance fixtures module", "packages/x/src/conformance-fixtures.ts"],
    ["a module of test fakes", "packages/x/src/testing.ts"], ["the test host context", "packages/x/src/test-host-context.ts"],
    ["the design fixtures", "src/app/design-fixtures/nav.ts"],
    ["a module recorded as test-only", "packages/x/src/conformance-entry.ts"],
  ])("leaves out %s", (_, file) => {
    passes({ [file]: 'export const PAGES = ["/gone"]; export const nav = [{ href: "/gone" }];' });
  });

  it.each([
    ["a module beside a test-only one", "packages/x/src/conformance-entries.ts"],
    ["a page in a folder named test", "src/app/a/test/page.tsx"],
    ["a file of a package outside its src folder", "packages/x/bin/a.mjs"],
  ])("reads %s", (_, file) => {
    refuses(`${file}:1: PAGES names /gone`, { [file]: 'export const PAGES = ["/gone"];' });
  });
});

describe("the recorded list", () => {
  it("holds a recorded address, once for each entry", () => {
    passes(pages("/gone"), { head: list([entry]) });
    refuses("src/list.ts:1: PAGES names /gone", pages("/gone", "/gone"), { head: list([entry]) });
  });

  it("fails on an entry that is no longer found", () => {
    refuses(`Remove src/list.ts PAGES /gone from entries in ${LIST}`, pages("/a"), { head: list([entry]) });
  });

  it("only shrinks against the base", () => {
    const base = { [LIST]: list() };
    refuses("src/list.ts PAGES /gone", pages("/gone"), { head: list([entry]), base });
    passes(pages("/a"), { base: { [LIST]: list([entry]) } });
    passes(pages("/gone"), { head: list([entry]), base: { "other.ts": "" } });
    refuses(LIST, pages("/gone"), { head: list([entry]), base: { [GATE]: "" } });
    passes(pages("/gone"), { head: list([entry]), base: { [LIST]: list([], [], 0) } });
  });

  it.each([
    ["an issue", list([{ ...entry, issue: "1" }]), "needs an issue"],
    ["a reason", list([{ ...entry, reason: " " }]), "needs a reason"],
    ["a single entry", list([entry, entry]), "duplicate entry"],
    ["a reason beside another server's list", list([], [{ file: "src/list.ts", name: "PAGES" }]), "needs a reason"],
    ["the address of a link of another server", list([], [{ file: "src/list.ts", name: "href", reason: "x" }]), "Invalid"],
    ["this stage", list([], [], 2), "stage 1"],
  ])("needs %s", (_, head, reason) => {
    refuses(reason, pages("/gone"), { head, base: { [LIST]: list() } });
  });

  it("leaves out a list of addresses that are not the app's, as long as it is needed", () => {
    const other = { file: "src/list.ts", name: "PAGES", reason: "Addresses of another server." };
    const base = { [LIST]: list() };
    passes(pages("/gone", "/far"), { head: list([], [other]), base });
    refuses("it hides nothing", pages("/a"), { head: list([], [other]), base });
    const link = { file: "src/nav.ts", name: "url", address: "/far", reason: "An address of another server." };
    const nav = (...urls) => ({ "src/nav.ts": `const nav = ${JSON.stringify(urls.map((url) => ({ url })))};` });
    passes(nav("/far"), { head: list([], [link]), base });
    refuses("src/nav.ts:1: url names /gone", nav("/far", "/gone"), { head: list([], [link]), base });
  });
});

it("holds the recorded list on the repository tree", () => {
  const { ok, lines } = runCheck();
  expect(ok, lines.join("\n")).toBe(true);
}, 120_000);
