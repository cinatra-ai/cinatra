import { describe, expect, it } from "vitest";
import { ALLOW_REL, GATE_REL, RECORDED_REL, runCheck } from "../core-outside-system-gate.mjs";
import { envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const rule = "connected-address-path";

function check(files, paths = [], endpoints = {}) {
  const tree = {
    "package.json": { name: "core", dependencies: {} },
    [GATE_REL]: "// fixture",
    [ALLOW_REL]: {
      categories: { own: "core itself" }, dependencies: {}, "first-party-endpoint-files": endpoints,
      "project-tooling-calls": [], "install-scripts": [],
    },
    [RECORDED_REL]: {
      dependencies: [], "fixed-outside-host-in-call-stage": 3, "fixed-outside-host-in-call": [],
      [`${rule}-stage`]: 5, [rule]: paths,
      "fixed-outside-host-in-script": [], "fixed-outside-host-in-shell-script": [],
    },
    "src/app/api/flight/route.ts": "",
    "src/app/api/data/v1/[...path]/route.ts": "",
    ...files,
  };
  const fixture = makeFloorRepo({ base: tree, head: tree });
  try {
    return runCheck({ repoRoot: fixture.root, env: envWithoutBase() });
  } finally {
    fixture.cleanup();
  }
}

function expectFound(r, found) {
  const text = r.lines.join("\n");
  const reported = text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("+ "));
  expect(reported.sort()).toEqual(found.map((line) => `+ ${line}`).sort());
  expect(r.counts.pathFindings, text).toBe(found.length);
  expect(r.ok, text).toBe(found.length === 0);
}

const red = { "src/red.ts": 'const RED = { open: "/kites/red" };' };
const refuses = (source, path = "/kites/view", name = "open") => {
  expectFound(check({ "src/read.ts": source }), [`src/read.ts:1 ${name} ${path}`]);
};
// The red file proves that the check of this stage ran.
const accepts = (source) => expectFound(check({ "src/read.ts": source, ...red }), ["src/red.ts:1 RED /kites/red"]);

describe("addresses passed on in a file", () => {
  it.each([
    ["a parameter", 'function open(base) { return base + "/kites/view"; } open(row.siteUrl);'],
    ["a parameter of a constant function", 'const open = ((id, base) => `${base}/kites/view`) as Open; open(1, siteUrl);', "(module)"],
    ["a default of a parameter", 'function open(base = siteUrl) { return base + "/kites/view"; }'],
    ["a parameter through two functions", 'function open(base) { return base + "/kites/view"; } function go(at) { open(at.trim()); } go(siteUrl);'],
    ["one of two calls", 'function open(base) { return base + "/kites/view"; } open(other); open(siteUrl);'],
    ["a value set later", 'function open() { let url: URL; try { url = new URL(siteUrl); } catch { return; } return url.origin + "/kites/view"; }'],
    ["a changed value", 'function open() { let base = other; base = siteUrl.trim(); return base + "/kites/view"; }'],
    ["a value set to two names at once", 'function open() { let base, next; base = next = siteUrl; return base + "/kites/view"; }'],
    ["a value declared with var", 'function open() { if (x) { var base = siteUrl; } return base + "/kites/view"; }'],
    ["a cut value", 'const open = () => `${siteUrl.slice(0, -1)}/kites/view`;'],
    ["origin and path name in one text", 'function open() { const url = new URL(siteUrl); const base = `${url.origin}${url.pathname}`; return base + "/kites/view"; }'],
    ["origin and path name added", 'function open() { const url = new URL(siteUrl); const base = url.origin + url.pathname; return `${base}/kites/view`; }'],
    ["an address held as a written text", 'const siteUrl = "https://kite.example"; const open = () => `${siteUrl}/kites/view`;'],
    ["origin and path name before the path in one text", 'function open() { const url = new URL(siteUrl); return `${url.origin}${url.pathname}/kites/view`; }'],
    ["origin and path name before the path added", 'function open() { const url = new URL(siteUrl); return url.origin + url.pathname + "/kites" + "/view"; }'],
    ["origin and path name in one text with a path added", 'function open() { const url = new URL(siteUrl); return `${url.origin}${url.pathname}` + "/kites/view"; }'],
    ["origin added to a text that starts with the path name", 'function open() { const url = new URL(siteUrl); return url.origin + `${url.pathname}/kites/view`; }'],
    ["a named part of a parsed URL", 'function open() { const { origin } = new URL(siteUrl); return origin + "/kites/view"; }'],
    ["a part taken out later", 'function open() { let root; ({ root } = parseRoot(siteUrl)); return root + "/kites/view"; }'],
    ["a renamed part taken out later", 'function open() { let base; ({ root: base } = parseRoot(siteUrl)); return base + "/kites/view"; }'],
    ["a renamed part with a default taken out later", 'function open() { let base; ({ root: base = other } = parseRoot(siteUrl)); return base + "/kites/view"; }'],
    ["a default of a renamed part taken out later", 'function open() { let base; ({ root: base = siteUrl } = row); return base + "/kites/view"; }'],
    ["a default of a part taken out later", 'function open() { let root; ({ root = siteUrl } = row); return root + "/kites/view"; }'],
    ["a default of a named part", 'function open() { const { root = siteUrl } = row; return root + "/kites/view"; }'],
    ["a value set later to a part of a list", 'function open() { let [base] = row; base = siteUrl; return base + "/kites/view"; }'],
    ["a function called where it stands", '(function open(base) { return base + "/kites/view"; })(siteUrl);', "(module)"],
    ["an arrow function called where it stands", '((id, base) => base + "/kites/view")(1, siteUrl);', "(module)"],
    ["a call of a function inside itself", '(function open(base) { if (base) return base + "/kites/view"; open(siteUrl); })();', "(module)"],
    ["a named part of a helper's result", 'function open() { const { root: base } = parseRoot(siteUrl); return base + "/kites/view"; }'],
  ])("refuses a path on %s", (_, source, name) => refuses(source, "/kites/view", name));

  it("follows values that depend on each other", () => {
    refuses('function open() { let a = b; var b = a; a = c; var c = b; b = siteUrl; return c + "/kites/view"; }');
  });

  it.each([
    ["a parameter that gets another value", 'function open(base, id) { return id + "/kites/view"; } open(siteUrl, other);'],
    ["a function of the same name", 'function open(base) { return base + "/kites/view"; } { const open = other; open(siteUrl); } row.open(siteUrl);'],
    ["a spread argument", 'function open(base) { return base + "/kites/view"; } open(...siteUrl);'],
    ["the rest of the arguments", 'function open(...base) { return base + "/kites/view"; } open(siteUrl);'],
    ["another value of the same name", 'function one() { let base = siteUrl; } function two() { let base = other; return base + "/kites/view"; }'],
    ["an address with added text", 'const base = `${siteUrl}/api/flight`; base + "/kites/view"; const next = `${siteUrl}${id}`; next + "/kites/view";'],
    ["a part of another object", 'const { base } = { base: siteUrl }; base + "/kites/view"; const { ...rest } = parseRoot(siteUrl); rest + "/kites/view";'],
    ["origin and path name without a path", 'function open() { const url = new URL(siteUrl); return `${url.origin}${url.pathname}`; }'],
    ["origin and path name before another value", 'function open() { const url = new URL(siteUrl); return `${url.origin}${url.pathname}${id}/kites/view`; }'],
    ["origin and path name of another URL", 'function open() { const url = new URL(other); return `${url.origin}${url.pathname}/kites/view`; }'],
    ["a part of another value taken out later", 'let base; let id; ({ base } = { base: siteUrl }); ({ ...id } = parseRoot(siteUrl)); base + "/kites/view"; id + "/kites/view";'],
    ["another argument of a function called where it stands", '(function open(base, id) { return id + "/kites/view"; })(siteUrl, other);'],
    ["another value set to two names at once", 'let base, next = siteUrl; base = next = other; base + "/kites/view";'],
    ["a served path", 'function open(base) { return base + "/api/flight"; } open(siteUrl);'],
    ["values in a circle", 'let a = b; let b = a; a + "/kites/view";'],
  ])("accepts %s", (_, source) => accepts(source));
});

describe("compared path names", () => {
  it.each([
    ["equality", 'const open = (url) => url.pathname === "/kites/view";'],
    ["the text on the left", 'const open = (url) => "/kites/view" != url["pathname"];'],
    ["the beginning", 'const open = (url) => new URL(url).pathname.startsWith("/kites/view");'],
    ["equality without the slash at the end", 'const open = (url) => url.pathname.replace(/\\/+$/, "") === "/kites/view";'],
    ["the beginning without one slash at the end", 'const open = (url) => url.pathname.replace(/\\/$/, "").startsWith("/kites/view");'],
    ["the end, on a saved address", 'function open() { const path = new URL(siteUrl).pathname.replace("x", ""); return path.endsWith("/kites/view"); }'],
    ["the end of the saved text", 'const open = () => row.serverUrl.endsWith("/kites/view");'],
  ])("refuses %s", (_, source) => refuses(source));

  it("keeps the recorded path free of a query and of dot segments", () => {
    refuses('const open = (url) => url.pathname.startsWith("/kites/./view/?id");', "/kites/view/");
  });

  it.each([
    ["a served path", 'url.pathname === "/api/flight"; url.pathname.startsWith("/api/flight");'],
    ["the beginning of a route", 'url.pathname.startsWith("/api/data/");'],
    ["the root", 'url.pathname === "/"; url.pathname.startsWith("/"); siteUrl.endsWith("/");'],
    ["a request to core", 'request.nextUrl.pathname === "/kites/view"; nextUrl.pathname.startsWith("/kites/view");'],
    ["a request to core without the slash at the end", 'request.nextUrl.pathname.replace(/\\/+$/, "") === "/kites/view";'],
    ["the rest of a path name", 'url.pathname.slice(4) === "/kites/view"; url.pathname.replace(/^\\/api/, "") === "/kites/view"; url.pathname.replace(/\\/+$/, "/api") === "/kites/view";'],
    ["the end of an unknown path name", 'url.pathname.endsWith("/kites/view");'],
    ["another value", 'path === "/kites/view"; path.startsWith("/kites/view"); url.host === "/kites/view";'],
    ["the result of a plain function", 'clean(/\\/+$/, "") === "/kites/view";'],
    ["a text that is no path", 'url.pathname === "kites/view"; siteUrl.startsWith("https://kites.example/view");'],
    ["a comparison with a value", 'url.pathname === expected; url.pathname.startsWith(expected); url.pathname.startsWith();'],
    ["another method", 'url.pathname.split("/kites/view"); url.pathname + "/kites/view" ;'],
  ])("accepts %s", (_, source) => accepts(source));
});

describe("a path held in a constant", () => {
  it.each([
    ["added", 'const VIEW = "/kites/view"; const open = () => siteUrl.slice(0, 9) + VIEW;'],
    ["in a template", 'const VIEW = `/kites/view`; const open = () => `${siteUrl}${(VIEW)}`;'],
    ["in new URL", 'const VIEW = "/kites/view" as const; const open = () => new URL(VIEW, siteUrl);'],
    ["in parts, declared below", 'const open = () => siteUrl + KITES + "/view"; const KITES = "/kites";'],
    ["of the inner scope", 'const VIEW = "/api/flight"; function open() { const VIEW = "/kites/view"; return siteUrl + VIEW; }'],
  ])("refuses a path %s", (_, source) => refuses(source));

  it.each([
    ["a served path", 'const VIEW = "/api/flight"; siteUrl + VIEW;'],
    ["another base", 'const VIEW = "/kites/view"; other + VIEW;'],
    ["a value that can change", 'let VIEW = "/kites/view"; siteUrl + VIEW;'],
    ["an imported name", 'import { VIEW } from "./view"; siteUrl + VIEW;'],
    ["a parameter of the same name", 'const VIEW = "/kites/view"; const open = (VIEW) => siteUrl + VIEW;'],
  ])("accepts %s", (_, source) => accepts(source));
});

describe("address names of record types", () => {
  const use = 'function open(row) { return row.kiteUrl + "/kites/view"; }';
  it.each([
    ["a type with a connection", "export type Kite = { connectionId: string; kiteUrl: string };"],
    ["an interface with a key", "interface Kite { readonly kiteApiKey?: string; kiteUrl?: string }"],
    ["an address that can be empty", 'type Kite = { "nangoConnectionId": string; "kiteUrl": string | null | undefined };'],
    ["a type inside a type", "type Kites = { rows: Array<{ apiKey: string; kiteUrl: string }> };"],
  ])("takes the name from %s", (_, type) => {
    expectFound(check({ "src/kite.ts": type, "src/read.ts": use }), ["src/read.ts:1 open /kites/view"]);
  });

  it.each([
    ["a type without connection and key", "type Kite = { id: string; kiteUrl: string };"],
    ["a type that is no text", "type Kite = { apiKey: string; kiteUrl: URL | string };"],
    ["a type that is only empty", "type Kite = { apiKey: string; kiteUrl: null };"],
    ["a client file", '"use client"; type Kite = { apiKey: string; kiteUrl: string };'],
  ])("takes no name from %s", (_, type) => {
    expectFound(check({ "src/kite.ts": type, "src/read.ts": use, ...red }), ["src/red.ts:1 RED /kites/red"]);
  });

  it("takes only names that end in Url", () => {
    const source = 'type Kite = { apiKey: string; kiteUrls: string }; row.kiteUrls + "/kites/view";';
    accepts(source);
    refuses(source.replaceAll("kiteUrls", "kiteUrl"), "/kites/view", "(module)");
  });

  it("takes no name from a first-party endpoint file", () => {
    const type = "type Kite = { apiKey: string; kiteUrl: string };";
    expectFound(check({ "src/kite.ts": type, "src/read.ts": use, ...red }, [], { "src/kite.ts": "own service" }),
      ["src/red.ts:1 RED /kites/red"]);
  });
});
