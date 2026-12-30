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
      [`${rule}-stage`]: 7, [rule]: paths,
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
    ["a method called on a name", 'class Kite { open(base) { return `${base}/kites/view`; } } const kite = new Kite(); kite?.open(new URL(siteUrl).origin);'],
    ["a method called on a typed parameter", 'class Kite { open(base: string) { return base + "/kites/view"; } } function go(kite: Kite) { kite.open(siteUrl); }'],
    ["a method called inside its class", 'class Kite { go() { return this.open(siteUrl); } open(base) { return base + "/kites/view"; } }'],
    ["a static method", 'class Kite { static open(base) { return base + "/kites/view"; } } Kite.open(siteUrl);'],
    ["a private method", 'class Kite { go() { return this.#open(siteUrl); } #open(base) { return base + "/kites/view"; } }', "#open"],
    ["a function in a field of a class", 'class Kite { open = (base) => base + "/kites/view"; } new Kite().open(siteUrl);'],
    ["a method of an object", 'const kite = { open(base) { return base + "/kites/view"; } }; kite.open(siteUrl);'],
    ["a function under a key of an object", 'const kite = { open: (base) => base + "/kites/view" }; kite.open(siteUrl);'],
    ["a constructor", 'class Kite { constructor(base) { send(base + "/kites/view"); } } new Kite(siteUrl);', "constructor"],
    ["a constructor of a class in a const", 'const Kite = class { constructor(base) { send(base + "/kites/view"); } }; new Kite(siteUrl);', "constructor"],
    ["a field that a constructor sets", 'class Kite { base: string; constructor(base: string) { this.base = base; } open() { return this.base + "/kites/view"; } } new Kite(siteUrl);'],
    ["a private field that a constructor sets", 'class Kite { #base; constructor(base) { this.#base = base.trim(); } open() { return `${this.#base}/kites/view`; } } new Kite(siteUrl);'],
    ["a field that a constructor declares", 'class Kite { constructor(private readonly base: string) {} open() { return this.base + "/kites/view"; } } new Kite(siteUrl);'],
    ["a field with an address from the start", 'class Kite { base = siteUrl; open() { return this.base + "/kites/view"; } }'],
    ["a field that is compared", 'class Kite { constructor(private at: URL) {} open() { return this.at.pathname === "/kites/view"; } } new Kite(new URL(siteUrl));'],
  ])("refuses a path on %s", (_, source, name) => refuses(source, "/kites/view", name));

  it.each([
    ["a method that gets another value", 'class Kite { open(base, id) { return id + "/kites/view"; } } new Kite().open(siteUrl, other);'],
    ["a method of the same name of another class", 'class Kite { open(base) { return base + "/kites/view"; } } class Boat { open(base) {} } new Boat().open(siteUrl);'],
    ["a method of the same name of an unknown object", 'class Kite { open(base) { return base + "/kites/view"; } } row.open(siteUrl);'],
    ["a constructor that gets another value", 'class Kite { constructor(base) { send(base + "/kites/view"); } } new Kite(other); class Boat { constructor(base) {} } new Boat(siteUrl);'],
    ["a field with another value", 'class Kite { constructor(base, id) { this.id = id; } id; open() { return this.id + "/kites/view"; } } new Kite(siteUrl, other);'],
    ["a field of the same name of another class", 'class Boat { constructor(private base) {} } new Boat(siteUrl); class Kite { base = other; open() { return this.base + "/kites/view"; } }'],
    ["a served path", 'class Kite { constructor(private base) {} open() { return this.base + "/api/flight"; } } new Kite(siteUrl);'],
    ["a comparison of an origin in a field", 'class Kite { constructor(private at) {} open() { return this.at === "/kites/view"; } } new Kite(new URL(siteUrl).origin);'],
    ["an argument behind a spread", 'class Kite { constructor(id, base) { send(base + "/kites/view"); } } new Kite(...ids, siteUrl);'],
    ["a constructor without arguments", 'class Kite { constructor(base) { send(base + "/kites/view"); } } new Kite;'],
  ])("accepts %s", (_, source) => accepts(source, TO_A_CLASS));
});

describe("an address taken out in a parameter", () => {
  it.each([
    ["under another name", 'function open({ siteUrl: base }) { return base + "/kites/view"; }'],
    ["under another name with a default", 'const open = ({ siteUrl: base = "" }: Row) => `${base}/kites/view`;'],
    ["from an object", 'function open({ base }) { return base + "/kites/view"; } open({ id: 1, base: siteUrl });'],
    ["from an object under a second name", 'function open({ base: at }: Options) { return at + "/kites/view"; } open({ "base": siteUrl });'],
    ["from an object with a short property", 'function open({ base }) { return base + "/kites/view"; } function go() { const base = siteUrl.trim(); open({ base }); }'],
    ["from an object kept in a const", 'function open({ base }) { return base + "/kites/view"; } const options = { base: siteUrl } as const; open(options);'],
    ["from an object given to a constructor", 'class Kite { constructor({ base }) { this.base = base; } base; open() { return this.base + "/kites/view"; } } new Kite({ base: siteUrl });'],
    ["from an object with a constant as the key", 'function open({ base }) { return base + "/kites/view"; } const BASE = "base"; open({ [BASE]: siteUrl });'],
    ["from an object with three dots beside it", 'function open({ base }) { return base + "/kites/view"; } open({ ...row, base: siteUrl });'],
    ["from a parsed URL", 'function open({ origin }) { return origin + "/kites/view"; } open(new URL(siteUrl));'],
    ["from a helper's result", 'function open({ root }) { return root + "/kites/view"; } open(parseRoot(siteUrl));'],
    ["with a default", 'function open({ base = siteUrl }) { return base + "/kites/view"; }'],
    ["from the default of the parameter", 'function open({ base } = { base: siteUrl }) { return base + "/kites/view"; }'],
  ])("refuses a path on an address %s", (_, source, name) => refuses(source, "/kites/view", name));

  it.each([
    ["another property", 'function open({ id }) { return id + "/kites/view"; } open({ base: siteUrl, id: other });'],
    ["another name for another property", 'function open({ siteUrl, root: base }) { return base + "/kites/view"; }'],
    ["the rest of an object", 'function open({ ...base }) { return base + "/kites/view"; } open({ base: siteUrl });'],
    ["another property of an object behind three dots", 'function open({ id }) { return id + "/kites/view"; } const options = { base: siteUrl }; open({ ...options, id: other });'],
    ["a property that is not given", 'function open({ base }) { return base + "/kites/view"; } open({ ...row, id: siteUrl });'],
    ["the host name of a parsed URL", 'function open({ hostname }) { return hostname + "/kites/view"; } open(new URL(siteUrl));'],
    ["a served path", 'function open({ siteUrl: base }) { return base + "/api/flight"; }'],
    ["a key that is not written", 'function open({ [key]: base }) { return base + "/kites/view"; } open({ [key]: siteUrl });'],
  ])("accepts %s", (_, source) => accepts(source, TO_A_PARAMETER));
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
  ])("accepts %s", (_, source) => accepts(source, IN_A_CONST));
});
