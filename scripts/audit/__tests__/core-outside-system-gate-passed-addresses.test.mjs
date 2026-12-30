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
      [`${rule}-stage`]: 8, [rule]: paths,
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

const refuses = (source, path = "/kites/view", name = "open") => {
  expectFound(check({ "src/read.ts": source }), [`src/read.ts:1 ${name} ${path}`]);
};
// Beside each accepted case stands a red file that only the new rule of its group finds. So no
// accepted case passes when that rule is off.
const accepts = (source, control) => {
  expectFound(check({ "src/read.ts": source, "src/red.ts": control }), ["src/red.ts:1 red /kites/red"]);
};
const PASSED_ON = 'function red(base) { return base + "/kites/red"; } red(siteUrl);';
const IN_A_CONST = 'const RED = "/kites/red"; const red = () => siteUrl + RED;';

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
    ["a named default of a part taken out later", 'function open(at = siteUrl) { let root; ({ root = at } = row); return root + "/kites/view"; }'],
    ["a default of a named part", 'function open() { const { root = siteUrl } = row; return root + "/kites/view"; }'],
    ["a value set later to a part of a list", 'function open() { let [base] = row; base = siteUrl; return base + "/kites/view"; }'],
    ["a function called where it stands", '(function open(base) { return base + "/kites/view"; })(siteUrl);', "(module)"],
    ["an arrow function called where it stands", '((id, base) => base + "/kites/view")(1, siteUrl);', "(module)"],
    ["a call of a function inside itself", '(function open(base) { if (base) return base + "/kites/view"; open(siteUrl); })();', "(module)"],
    ["a named part of a helper's result", 'function open() { const { root: base } = parseRoot(siteUrl); return base + "/kites/view"; }'],
    ["an address taken out under another name", 'function open() { const { siteUrl: base } = row; return base + "/kites/view"; }'],
    ["an address taken out under another name with a default", 'function open() { const { "siteUrl": base = "" } = row; return base + "/kites/view"; }'],
    ["an address taken out later under another name", 'function open() { let base; ({ siteUrl: base } = row); return base + "/kites/view"; }'],
    ["an address taken out of each row", 'function open() { for (const { siteUrl: base } of rows) send(base + "/kites/view"); }'],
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
    ["the host name of an address", 'const { hostname } = new URL(siteUrl); `${hostname}/kites/view`; const { port: id } = new URL(siteUrl); id + "/kites/view";'],
    ["the host name of an address taken out later", 'let hostname, id; ({ hostname } = new URL(siteUrl)); hostname + "/kites/view"; ({ host: id } = new URL(siteUrl)); id + "/kites/view";'],
    ["another name for another property", 'const { siteUrl, root: base } = row; base + "/kites/view";'],
    ["values in a circle", 'let a = b; let b = a; a + "/kites/view";'],
  ])("accepts %s", (_, source) => accepts(source, PASSED_ON));
});

const TO_A_CLASS = 'class Red { base; constructor(base) { this.base = base; } red() { return this.base + "/kites/red"; } } new Red(siteUrl);';
const TO_A_PARAMETER = 'function red({ base }) { return base + "/kites/red"; } red({ base: siteUrl });';

describe("addresses handed on to a method or a constructor", () => {
  it.each([
    ["a method called on a new object", 'class Kite { open(id, base) { return base + "/kites/view"; } } new Kite().open(1, siteUrl);'],
    ["a method called on a typed parameter", 'class Kite { open(base) { return base + "/kites/view"; } } function go(kite: Kite) { kite.open(siteUrl); }'],
    ["a private method called inside its class", 'class Kite { go() { return this.#open(siteUrl); } #open(base) { return base + "/kites/view"; } }', "#open"],
    ["a function in a field of a class", 'class Kite { open = (base) => base + "/kites/view"; } new Kite().open(siteUrl);'],
    ["a method of an object literal", 'const kite = { open(base) { return base + "/kites/view"; } }; kite.open(siteUrl);'],
    ["a function under a key of an object literal", 'const kite = { open: (base) => base + "/kites/view" }; kite.open(siteUrl);'],
    ["a constructor", 'class Kite { constructor(base) { send(base + "/kites/view"); } } new Kite(siteUrl);', "constructor"],
    ["a field that a constructor sets", 'class Kite { base; constructor(base) { this.base = base; } open() { return this.base + "/kites/view"; } } new Kite(siteUrl);'],
    ["a field that a constructor declares", 'class Kite { constructor(private base) {} open() { return this.base + "/kites/view"; } } new Kite(siteUrl);'],
    ["a field that holds an address from the start", 'class Kite { base = siteUrl; open() { return this.base + "/kites/view"; } }'],
  ])("refuses a path on an address in %s", (_, source, name) => refuses(source, "/kites/view", name));

  it.each([
    ["a path on another parameter of the method", 'class Kite { open(base, id) { return id + "/kites/view"; } } new Kite().open(siteUrl, other);'],
    ["a method of the same name in another class", 'class Kite { open(base) { return base + "/kites/view"; } } class Boat { open(base) {} } new Boat().open(siteUrl);'],
    ["a method of the same name on a parameter without a type", 'class Kite { open(base) { return base + "/kites/view"; } } function go(row) { row.open(siteUrl); }'],
    ["a constructor when only another class gets the address", 'class Kite { constructor(base) { send(base + "/kites/view"); } } class Boat { constructor(base) {} } new Kite(other); new Boat(siteUrl);'],
    ["a path on another field", 'class Kite { base; id; constructor(base, id) { this.base = base; this.id = id; } open() { return this.id + "/kites/view"; } } new Kite(siteUrl, other);'],
    ["a field of the same name in another class", 'class Boat { constructor(private base) {} } new Boat(siteUrl); class Kite { base = other; open() { return this.base + "/kites/view"; } }'],
    ["a served path on a field", 'class Kite { constructor(private base) {} open() { return this.base + "/api/flight"; } } new Kite(siteUrl);'],
    ["an argument behind a spread argument", 'class Kite { constructor(id, base) { send(base + "/kites/view"); } } function go(ids) { new Kite(...ids, siteUrl); }'],
  ])("accepts %s", (_, source) => accepts(source, TO_A_CLASS));
});

describe("an address taken out in a parameter", () => {
  it.each([
    ["a property with the name of an address", 'function open({ siteUrl: base }) { return base + "/kites/view"; }'],
    ["a property that the call gives an address", 'function open({ base }) { return base + "/kites/view"; } open({ id: 1, base: siteUrl });'],
    ["a property in the short form", 'function open({ base }) { return base + "/kites/view"; } function go() { const base = siteUrl.trim(); open({ base }); }'],
    ["a property of an object kept in a const", 'function open({ base }) { return base + "/kites/view"; } const options = { base: siteUrl }; open(options);'],
    ["a property whose key is a constant", 'function open({ base }) { return base + "/kites/view"; } const BASE = "base"; open({ [BASE]: siteUrl });'],
    ["a property behind three dots of another value", 'function open({ base }) { return base + "/kites/view"; } function go(row) { open({ ...row, base: siteUrl }); }'],
    ["the origin of a parsed URL", 'function open({ origin }) { return origin + "/kites/view"; } open(new URL(siteUrl));'],
    ["a default of the property", 'function open({ base = siteUrl }) { return base + "/kites/view"; }'],
    ["a default of the parameter", 'function open({ base } = { base: siteUrl }) { return base + "/kites/view"; }'],
  ])("refuses a path on %s", (_, source) => refuses(source));

  it.each([
    ["another property of the same call", 'function open({ id }) { return id + "/kites/view"; } open({ base: siteUrl, id: other });'],
    ["the rest of an object", 'function open({ ...base }) { return base + "/kites/view"; } open({ base: siteUrl });'],
    ["a property that comes through three dots", 'function open({ base }) { return base + "/kites/view"; } const options = { base: siteUrl }; open({ ...options });'],
    ["the host name of a parsed URL", 'function open({ hostname }) { return hostname + "/kites/view"; } open(new URL(siteUrl));'],
  ])("accepts a path on %s", (_, source) => accepts(source, TO_A_PARAMETER));
});

describe("a path held in a constant", () => {
  it.each([
    ["added", 'const VIEW = "/kites/view"; const open = () => siteUrl.slice(0, 9) + VIEW;'],
    ["in a template", 'const VIEW = `/kites/view`; const open = () => `${siteUrl}${(VIEW)}`;'],
    ["in new URL", 'const VIEW = "/kites/view" as const; const open = () => new URL(VIEW, siteUrl);'],
    ["in parts, declared below", 'const open = () => siteUrl + KITES + "/view"; const KITES = "/kites";'],
    ["in a let (stage 8)", 'let VIEW = "/kites/view"; const open = () => siteUrl + VIEW;'],
    ["of the inner scope", 'const VIEW = "/api/flight"; function open() { const VIEW = "/kites/view"; return siteUrl + VIEW; }'],
  ])("refuses a path %s", (_, source) => refuses(source));

  it.each([
    ["a served path", 'const VIEW = "/api/flight"; siteUrl + VIEW;'],
    ["another base", 'const VIEW = "/kites/view"; other + VIEW;'],
    ["an imported name", 'import { VIEW } from "./view"; siteUrl + VIEW;'],
    ["a parameter of the same name", 'const VIEW = "/kites/view"; const open = (VIEW) => siteUrl + VIEW;'],
  ])("accepts %s", (_, source) => accepts(source, IN_A_CONST));
});

describe("a path that a name has by default", () => {
  it.each([
    ["a parameter", 'function open(path = "/kites/view") { return siteUrl + path; }'],
    ["a parameter with a constant", 'const VIEW = "/kites/view"; function open(path: string = VIEW) { return `${siteUrl}${path}`; }'],
    ["a constant behind a constant", 'const VIEW = "/kites/view" as const, SHOWN = VIEW; function open(path = SHOWN) { return new URL(path, siteUrl); }'],
    ["a name taken out in a parameter", 'function open({ path = "/kites/view" }) { return siteUrl + path; }'],
    ["a name taken out later", 'function open(row) { const { shown: path = "/kites/view" } = row; return siteUrl + path; }'],
    ["another name of the parameter", 'function open(path = "/kites/view") { const at = path; return siteUrl + at; }'],
    ["a parameter of a method", 'class Kite { open(path = "/kites/view") { return siteUrl + path; } }'],
    ["a part taken out by an assignment", 'function open(row) { let path; ({ path = "/kites/view" } = row); return siteUrl + path; }'],
    ["a renamed part taken out by an assignment", 'const VIEW = "/kites/view"; function open(row) { let path; ({ shown: path = VIEW } = row); return siteUrl + path; }'],
    ["a part taken out in the head of a loop", 'function open(rows) { let path; for ({ path = "/kites/view" } of rows) send(siteUrl + path); }'],
    ["a part inside a part", 'function open(row) { let path; ({ view: { path = "/kites/view" } } = row); return siteUrl + path; }'],
    ["an element of a list", 'function open(row) { const [path = "/kites/view"] = row; return siteUrl + path; }'],
    ["an element of a list taken out by an assignment", 'function open(row) { let path; [path = "/kites/view"] = row; return siteUrl + path; }'],
    ["a call that passes another text", 'function open(path = "/kites/view") { return siteUrl + path; } open("/api/flight");'],
  ])("refuses %s", (_, source) => refuses(source));

  it.each([
    ["from the start", 'function open() { let path = "/kites/view"; if (id) path = other; return siteUrl + path; }'],
    ["later", 'function open() { let path; if (id) path = "/kites/view"; return `${siteUrl}${path}`; }'],
    ["together with another name", 'function open() { let path, shown; path = shown = "/kites/view"; return new URL(path, siteUrl); }'],
    ["to a parameter", 'function open(path) { path = "/kites/view"; return siteUrl + path; }'],
    ["in a circle", 'function open() { let path = shown; var shown = path; shown = "/kites/view"; return siteUrl + path; }'],
  ])("refuses a text that the file gives a name %s", (_, source) => refuses(source));

  it.each([
    ["in the default object of a parameter", 'function open({ path }: { path: string } = { path: "/kites/view" }) { return siteUrl + path; }'],
    ["in the default list of a parameter", 'function open([path] = ["/kites/view"]) { return siteUrl + path; }'],
    ["in an object of a declaration", 'function open() { const { path } = { path: "/kites/view" }; return siteUrl + path; }'],
    ["in a list of a declaration", 'function open() { const [id, path] = [other, "/kites/view"]; return siteUrl + path; }'],
    ["under another name, with a constant", 'const VIEW = "/kites/view"; function open({ shown: path } = { shown: VIEW }) { return `${siteUrl}${path}`; }'],
    ["in a list kept in a constant", 'const PAGE = ["/kites/view"]; function open([path] = PAGE) { return new URL(path, siteUrl); }'],
    ["in an object inside an object", 'function open({ page: { path } } = { page: { path: "/kites/view" } }) { return siteUrl + path; }'],
  ])("refuses a text %s", (_, source) => refuses(source));

  it.each([
    ["the default object of a parameter", 'function open({ base }: { base: string } = { base: siteUrl }) { return base + "/kites/view"; }'],
    ["a template that holds one name", 'function open(id) { let base = other; if (id) base = siteUrl; return `${base}` + "/kites/view"; }'],
  ])("reads an address the same way in %s", (_, source) => refuses(source));

  it("reads every text of every name in a join", () => {
    const source = 'function open(place = "/kites", path = "/view") { if (id) { place = "/boats"; path = "/list"; } return siteUrl + place + path; }';
    expectFound(check({ "src/read.ts": source }),
      ["/kites", "/kites/view", "/kites/list", "/boats", "/boats/view", "/boats/list"].map((path) => `src/read.ts:1 open ${path}`));
  });

  it("follows an address that a part has by default in the head of a loop", () => {
    refuses('function open(rows) { let base; for ({ base = siteUrl } of rows) send(base + "/kites/view"); }');
  });

  it("keeps the path in front of the name as a finding of its own", () => {
    expectFound(check({ "src/read.ts": 'function open(path = "/view") { return `${siteUrl}/kites${path}`; }' }),
      ["src/read.ts:1 open /kites", "src/read.ts:1 open /kites/view"]);
  });

  it("refuses a default that core does not serve behind a path that it serves", () => {
    refuses('function open(path = "/view") { return `${siteUrl}/api/flight${path}`; }', "/api/flight/view");
  });

  const DEFAULT = 'function red(path = "/kites/red") { return siteUrl + path; }';
  it.each([
    ["a route of core", 'function open(path = "/api/flight") { return siteUrl + path; }'],
    ["an empty text", 'function open(path = "") { return siteUrl + path; }'],
    ["another address", 'function open(path = "/kites/view") { return other + path; }'],
    ["another name with the same text", 'function open(path = "/kites/view") { { const path = other; return siteUrl + path; } }'],
    ["a part of a text", 'function open() { let text = "/kites/view", length; ({ length } = text); return siteUrl + length; }'],
    ["a renamed part of a text", 'function open() { let text = "/kites/view", size; ({ length: size } = text); return siteUrl + size; }'],
    ["another part of the same object", 'function open(row) { let path, id; ({ path = "/kites/view", id } = row); return siteUrl + id; }'],
    ["another element of the same list", 'function open(row) { let path, id; [path = "/kites/view", id] = row; return siteUrl + id; }'],
    ["another name with the same text set later", 'function open() { let path; { let path; path = "/kites/view"; } return siteUrl + path; }'],
    ["a route of core set later", 'function open() { let path = ""; if (id) path = "/api/flight"; return siteUrl + path; }'],
    ["a text in a field of a class (limit)", 'class Kite { path = "/kites/view"; open() { return siteUrl + this.path; } }'],
    ["a text added to a name (limit)", 'function open() { let path = ""; path += "/kites/view"; return siteUrl + path; }'],
    ["a text in an object that a call passes (limit)", 'function open({ path }) { return siteUrl + path; } open({ path: "/kites/view" });'],
    ["a text that is put together (limit)", 'function open(path = "/kites" + id) { return siteUrl + path; }'],
    ["another key of a default object", 'function open({ path, id } = { path: "/kites/view", id: other }) { return siteUrl + id; }'],
    ["another place in a default list", 'function open([path, id] = ["/kites/view", other]) { return siteUrl + id; }'],
    ["the rest of a default object", 'function open({ ...path } = { path: "/kites/view" }) { return siteUrl + path; }'],
    ["a text in an object that an assignment takes apart (limit)", 'function open() { let path; ({ path } = { path: "/kites/view" }); return siteUrl + path; }'],
    ["a text in an object that a loop takes apart (limit)", 'function open() { for (const { path } of [{ path: "/kites/view" }]) send(siteUrl + path); }'],
    ["a text given inside the join (limit)", 'function open(path) { return siteUrl + (path = "/kites/view"); }'],
    ["a text behind ?? (limit)", 'function open(row) { const path = row.path ?? "/kites/view"; return siteUrl + path; }'],
    ["a text that a call passes (limit)", 'function open(path) { return siteUrl + path; } open("/kites/view");'],
  ])("accepts %s", (_, source) => accepts(source, DEFAULT));
});

// Every place where a file gives a name a value, with every kind of value. One value never decides for another.
describe("a value of a name in a join, by its place and its kind", () => {
  const PLACES = {
    "a start value": (value) => ["", `let path = ${value};`],
    "an assignment": (value) => ["", `let path; path = ${value};`],
    "a default of a parameter": (value) => [`, path = ${value}`, ""],
    "a default in the short form, declared": (value) => ["", `let { path = ${value} } = row;`],
    "a default in the short form, assigned": (value) => ["", `let path; ({ path = ${value} } = row);`],
    "a default under another name, declared": (value) => ["", `let { shown: path = ${value} } = row;`],
    "a default under another name, assigned": (value) => ["", `let path; ({ shown: path = ${value} } = row);`],
    "a default in a list, declared": (value) => ["", `let [path = ${value}] = row;`],
    "a default in a list, assigned": (value) => ["", `let path; [path = ${value}] = row;`],
    "a default in the head of a loop, declared": (value) => ["", `for (let { path = ${value} } of rows)`],
    "a default in the head of a loop, assigned": (value) => ["", `let path; for ({ path = ${value} } of rows)`],
  };
  const JOINS = {
    a: "`${url.origin}${path}`", b: "url.origin + path", c: "new URL(path, siteUrl)",
    d: "url.origin + `${path}`", e: "`${url.origin}${`${path}`}`",
  };
  const PART = "new URL(siteUrl).pathname";
  const TEXT = '"/kites/view"';
  const later = (value) => `if (id) path = ${value};`;
  /** One file for each form of a join. */
  const files = (place, value, then = "") => Object.fromEntries(Object.entries(JOINS).map(([name, join]) => {
    const [param, setup] = PLACES[place](value);
    return [`src/${name}.ts`, `import { SHOWN } from "./shown"; const VIEW = ${TEXT}; ` +
      `function open(row, rows, id${param}) { const url = new URL(siteUrl); ${setup} { ${then} send(${join}); } }`];
  }));
  const everyJoin = Object.keys(JOINS).map((name) => `src/${name}.ts:1 open /kites/view`);

  describe.each(Object.keys(PLACES))("%s", (place) => {
    it.each([
      ["a written text", TEXT],
      ["the name of a text", "VIEW"],
      ["a part of the address, with a text set later", PART, later(TEXT)],
      ["a part of the address, with the name of a text set later", PART, later("VIEW")],
      ["a call, with a text set later", "read(row)", later(TEXT)],
      ["an imported name, with a text set later", "SHOWN", later(TEXT)],
      ["a written text, with a part of the address set later", TEXT, later(PART)],
      ["the name of a text, with a part of the address set later", "VIEW", later(PART)],
      ["a written text, with a call set later", TEXT, later("read(row)")],
    ])("refuses %s", (_, value, then) => {
      expectFound(check(files(place, value, then)), everyJoin);
    });

    it.each([
      ["a part of the address", PART],
      ["a part of the address, with a route of core set later", PART, later('"/api/flight"')],
      ["a call", "read(row)"],
      ["an imported name (limit)", "SHOWN"],
    ])("accepts %s", (_, value, then) => {
      expectFound(check({ ...files(place, value, then), "src/red.ts": "const red = () => siteUrl + \"/kites/red\";" }), ["src/red.ts:1 red /kites/red"]);
    });
  });

  it("keeps the text behind a name that holds a part of the address and a path", () => {
    const source = 'function open(id) { const url = new URL(siteUrl); let path = url.pathname; if (id) path = "/kites"; return url.origin + path + "/a2a"; }';
    expectFound(check({ "src/read.ts": source }), ["src/read.ts:1 open /a2a", "src/read.ts:1 open /kites/a2a"]);
  });

  it("accepts a text of the name that begins the join", () => {
    accepts('function open(id) { let base = siteUrl; if (id) base = "/kites/view"; return base + id; }', IN_A_CONST);
  });
});
