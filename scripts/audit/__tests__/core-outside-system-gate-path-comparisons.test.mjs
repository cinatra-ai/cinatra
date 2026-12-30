import { describe, expect, it } from "vitest";
import { ALLOW_REL, GATE_REL, PATH_RULE_STAGE, RECORDED_REL, runCheck } from "../core-outside-system-gate.mjs";
import { envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const rule = "connected-address-path";

function check(source, files = {}) {
  const tree = {
    "package.json": { name: "core", dependencies: {} },
    [GATE_REL]: "// fixture",
    [ALLOW_REL]: {
      categories: { own: "core itself" }, dependencies: {}, "first-party-endpoint-files": {},
      "project-tooling-calls": [], "install-scripts": [],
    },
    [RECORDED_REL]: {
      dependencies: [], "fixed-outside-host-in-call-stage": 3, "fixed-outside-host-in-call": [],
      [`${rule}-stage`]: 7, [rule]: [], "fixed-outside-host-in-script": [], "fixed-outside-host-in-shell-script": [],
    },
    "src/app/api/flight/route.ts": "",
    "src/app/api/kites/[id]/route.ts": "",
    "src/app/api/kites/[id]/edit/route.ts": "",
    "src/read.ts": source,
    ...files,
  };
  const fixture = makeFloorRepo({ base: tree, head: tree });
  try {
    return runCheck({ repoRoot: fixture.root, env: envWithoutBase() });
  } finally {
    fixture.cleanup();
  }
}

/** The reported lines. The check passes exactly when it reports none. */
const found = (result) => {
  const text = result.lines.join("\n");
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("+ src/read.ts"));
  expect(result.ok, text).toBe(lines.length === 0);
  return lines;
};

/** The paths the rule reports in one function that has the saved address `siteUrl`. */
const paths = (body, outside = "", files = {}) =>
  found(check(`${outside}\nfunction open(siteUrl, other) {\n${body}\n}`, files)).map((line) => line.split(" open ")[1]);

it("is stage 7", () => expect(PATH_RULE_STAGE).toBe(7));

describe("a connected address compared with a path", () => {
  const forms = [
    ["===", (value, path) => `return ${value} === ${path};`],
    ["!==", (value, path) => `return ${value} !== ${path};`],
    ["== with the path first", (value, path) => `return ${path} == ${value};`],
    ["!=", (value, path) => `return ${value} != ${path};`],
    ["startsWith", (value, path) => `return ${value}.startsWith(${path});`],
    ["endsWith", (value, path) => `return ${value}.endsWith(${path});`],
    ["includes", (value, path) => `return ${value}?.includes(${path});`],
    ["indexOf", (value, path) => `return ${value}.indexOf(${path}) > -1;`],
    ["lastIndexOf", (value, path) => `return ${value}.lastIndexOf(${path}) > -1;`],
    ["split", (value, path) => `return ${value}.split(${path})[0];`],
    ["replace", (value, path) => `return ${value}.replace(${path}, "");`],
    ["replaceAll", (value, path) => `return ${value}.replaceAll(${path}, "");`],
    ["a list written there", (value, path) => `return [${path}].includes(${value});`],
    ["a case", (value, path) => `switch (${value}) {\n case ${path}:\n return 1;\n }`],
  ];

  it.each(forms)("%s: a path of the connected system fails", (_, use) => {
    expect(paths(use("new URL(siteUrl).pathname", '"/kites/view"'))).toEqual(["/kites/view"]);
    expect(paths(use("siteUrl", "VIEW"), 'const VIEW = "/kites/view";')).toEqual(["/kites/view"]);
  });

  it.each(forms)("%s: core's own route and another value pass", (_, use) => {
    expect(paths(use("new URL(siteUrl).pathname", '"/api/flight"'))).toEqual([]);
    expect(paths(use("other.pathname", '"/kites/view"'))).toEqual([]);
  });

  it.each([
    ["a regular expression tested", "return /\\/kites\\/view/.test(new URL(siteUrl).pathname);", "/kites/view"],
    ["exec", "return /^\\/kites$/.exec(siteUrl.toLowerCase());", "/kites"],
    ["match", "return new URL(siteUrl).pathname.match(/\\/kites\\.php$/i);", "/kites.php"],
    ["matchAll", "return siteUrl.matchAll(/\\/kites\\//g);", "/kites/"],
    ["search", "return new URL(siteUrl).href.search(/\\/kites/);", "/kites"],
    ["replace", "return siteUrl.replace(/\\/kites\\/view$/, \"\");", "/kites/view"],
    ["split", "return siteUrl.toString().split(/\\/kites/)[0];", "/kites"],
    ["a constant", "return VIEW.test(siteUrl);", "/kites/view"],
    ["new RegExp", "return new RegExp(\"^\\\\/kites\\\\/view\").test(siteUrl);", "/kites/view"],
    ["a template", "return siteUrl.startsWith(`/kites/${other}`);", "/kites/${}"],
    ["a text that is put together", "return siteUrl.endsWith(\"/kites\" + \"/view\");", "/kites/view"],
    ["a list in a constant", "return PAGES.includes(new URL(siteUrl).pathname);", "/kites/list"],
  ])("%s", (_, body, path) => {
    expect(paths(body, 'const VIEW = /\\/kites\\/view/;\nconst PAGES = ["/kites/list", "/api/flight"];')).toEqual([path]);
  });

  it.each([
    ["no path in the expression", "return siteUrl.replace(/\\/+$/, \"\");"],
    ["a scheme as a text", "return siteUrl.startsWith(\"http://\");"],
    ["a slash only", "return new URL(siteUrl).pathname !== \"/\";"],
    ["another value in the expression", "return /\\/kites\\/view/.test(other.pathname);"],
    ["the beginning of core's route", "return new URL(siteUrl).pathname.startsWith(\"/api/kites/\");"],
    ["core's route after ^", "return /^\\/api\\/flight/.test(new URL(siteUrl).pathname);"],
    ["the beginning of core's route after ^", "return /^\\/api\\/kites\\//.test(new URL(siteUrl).pathname);"],
    ["a host after two slashes in an expression", "return siteUrl.replace(/\\/\\/www\\./, \"//\");"],
    ["an expression that begins with a host", "return /^\\/\\/localhost/.test(siteUrl);"],
    ["a text that begins with a host", "return siteUrl.startsWith(\"//www.example.com\");"],
    ["core's route with a part", "return new URL(siteUrl).pathname === \"/api/kites/7\";"],
  ])("%s passes", (_, body) => {
    expect(paths(body)).toEqual([]);
  });

  it.each([
    ["a lower case path named first", "const path = new URL(siteUrl).pathname.toLowerCase(); return path.startsWith(\"/kites/\");"],
    ["the whole URL named first", "const whole = new URL(siteUrl).href; return whole.includes(\"/kites/\");"],
    ["href, then trimmed", "return new URL(siteUrl).href.replace(/\\/+$/, \"\").endsWith(\"/kites/\");"],
    ["lower case, then trimmed", "return siteUrl.toLowerCase().replace(/\\/+$/, \"\").endsWith(\"/kites/\");"],
    ["the URL as a text named first", "const whole = new URL(siteUrl).toString(); return whole.indexOf(\"/kites/\");"],
  ])("keeps the address: %s", (_, body) => {
    expect(paths(body)).toEqual(["/kites/"]);
  });

  it.each([
    ["on the left", 'return instanceUrl === siteUrl + "/kites/view";'],
    ["on the right", 'return siteUrl + "/kites/view" === instanceUrl;'],
  ])("an address %s compared with an address and a path is reported once, as a join", (_, body) => {
    expect(paths(body)).toEqual(["/kites/view"]);
  });
});

describe("a URL with the origin of a saved address", () => {
  const read = (guard) => `
    function reduce(raw, siteUrl) {
      let pasted;
      let site;
      try {
        pasted = new URL(raw);
        site = new URL(siteUrl);
      } catch {
        return null;
      }
      ${guard}
      return pasted.pathname.startsWith("/kites/view/") ? pasted.pathname.slice("/kites/view".length) : pasted.pathname;
    }`;

  it.each([
    "if (pasted.origin !== site.origin) return null;",
    "if (site.origin != pasted.origin) return null;",
    "if (!(pasted.origin === new URL(siteUrl).origin)) return null;",
    'if (pasted["origin"] !== site.origin) return null;',
    "if (pasted.origin !== siteUrl) return null;",
    "const incoming = pasted.origin; if (incoming !== new URL(siteUrl).origin) return null;",
    "const incoming = pasted.origin; const mine = site.origin; if (mine !== incoming) return null;",
    "const { origin } = pasted; if (origin !== site.origin) return null;",
    "const { origin: incoming } = pasted; if (site.origin !== incoming) return null;",
    "const first = pasted.origin; const incoming = first.toLowerCase(); if (incoming !== site.origin) return null;",
    "let incoming; try { incoming = pasted.origin; } catch { return null; } if (incoming !== site.origin) return null;",
    "let incoming = null as string | null; try { incoming = pasted.origin; } catch { return null; } if (incoming !== site.origin) return null;",
    'let incoming = ""; ({ origin: incoming } = pasted); if (incoming !== site.origin) return null;',
    "const incoming = String(pasted.origin); if (incoming !== site.origin) return null;",
    'if ((pasted.origin ?? "") !== site.origin) return null;',
    "if (`${pasted.origin}` !== site.origin) return null;",
    "const url = pasted; if (url.origin !== site.origin) return null;",
  ])("is an address of that system: %s", (guard) => {
    expect(found(check(read(guard)))).toEqual(["+ src/read.ts:12 reduce /kites/view/"]);
  });

  it.each([
    "",
    "if (pasted.origin !== window.location.origin) return null;",
    'if (pasted.origin === "null") return null;',
    "if (pasted.host !== site.host) return null;",
    'const incoming = pasted.origin; if (incoming === "null") return null;',
    "const incoming = other.origin; if (incoming !== site.origin) return null;",
  ])("is none without that comparison: %s", (guard) => {
    expect(found(check(read(guard)))).toEqual([]);
  });
});

describe("an origin compared through a change of case", () => {
  const made = "const pasted = new URL(other); const site = new URL(siteUrl);";
  const sides = [
    "pasted.origin.toLowerCase() !== site.origin",
    "site.origin !== pasted.origin.toLowerCase()",
    "site.origin.toLowerCase() !== pasted.origin",
    "pasted.origin !== site.origin.toString()",
  ];

  it.each(sides)("says nothing about a join, on either side: %s", (test) => {
    expect(paths(`${made} if (${test}) return null; return pasted.origin + "/kites/view";`)).toEqual([]);
  });

  it.each(sides)("is read by a comparison, on either side: %s", (test) => {
    expect(paths(`${made} if (${test}) return null; return pasted.pathname.startsWith("/kites/");`)).toEqual(["/kites/"]);
  });

  it("is read by a join without the change", () => {
    expect(paths(`${made} if (pasted.origin !== site.origin) return null; return pasted.origin + "/kites/view";`))
      .toEqual(["/kites/view"]);
  });
});

it.each([
  ["through `new URL`", "if (new URL(raw).origin !== new URL(siteUrl).origin) return null;"],
  ["through `new URL` under a name", "const incoming = new URL(raw).origin; if (incoming !== new URL(siteUrl).origin) return null;"],
  ["through `new URL` taken apart", "const { origin } = new URL(raw); if (origin !== new URL(siteUrl).origin) return null;"],
  ["of the URL made from it", "const url = new URL(raw); if (url.origin !== new URL(siteUrl).origin) return null;"],
])("a text whose origin is compared %s is an address of that system", (_, guard) => {
  expect(paths(`const raw = other; ${guard} return raw.includes("/kites/");`)).toEqual(["/kites/"]);
});

// Next stage: a comparison of origins is not carried through a call, so that one call's comparison says nothing
// about what another call passes.
const same = "function same(a, b) { return a.origin === b.origin; }";

it.each([
  ["an origin handed to a function that compares it", "function same(incoming, siteUrl) { return incoming === new URL(siteUrl).origin; }",
    "const pasted = new URL(other); if (!same(pasted.origin, siteUrl)) return null; return pasted.pathname.startsWith(\"/kites/\");"],
  ["a URL handed to a function that compares it", same,
    "const pasted = new URL(other); if (!same(pasted, new URL(siteUrl))) return null; return pasted.pathname.startsWith(\"/kites/\");"],
  ["a URL that only shares a helper with a call that compares an address", same,
    "same(new URL(other), new URL(siteUrl)); const local = new URL(other); if (!same(local, new URL(other))) return null; " +
    "return local.pathname.startsWith(\"/kites/\");"],
])("a call carries no comparison: %s passes", (_, outside, body) => {
  expect(paths(body, outside)).toEqual([]);
});

describe("a comparison of origins passes on from an address only", () => {
  const app = "const app = new URL(process.env.APP_BASE_URL);";
  const rpc = 'function rpc() { return new URL("/exec/v1/rpc", app); }';
  const list = 'const MARKET = process.env.MARKET_URL;\nfunction list() { return MARKET + "/vendor/list"; }';

  it.each([
    ["a URL that only a comparison makes an address", [app, rpc,
      "function back(raw, siteUrl) { const to = new URL(raw); " +
      "if (to.origin !== app.origin && to.origin !== new URL(siteUrl).origin) return null; return to.href; }"]],
    ["a parameter that takes an address from a call", [app, rpc,
      "function isOwn(url) { return new URL(url).origin === app.origin; }",
      "function open(siteUrl) { return isOwn(siteUrl); }"]],
    ["the fallback of a compared name", [list,
      "function open(row, input) { let base = MARKET; if (row) base = row.siteUrl; " +
      "if (new URL(input).origin !== new URL(base).origin) return null; return input; }"]],
    ["the fallback of a name compared with the address", [list,
      "function open(row, siteUrl) { let base = MARKET; if (row) base = row.base; " +
      "if (new URL(base).origin !== new URL(siteUrl).origin) return null; return base; }"]],
    ["the default of a compared parameter", [list,
      "function open(siteUrl, base = MARKET) { if (new URL(base).origin !== new URL(siteUrl).origin) return null; return base; }"]],
    // Next stage: a chain of comparisons.
    ["a URL compared with one that a comparison makes an address", [
      "function open(x, y, siteUrl) { const a = new URL(x); const b = new URL(y); if (a.origin !== b.origin) return null; " +
      'if (b.origin !== new URL(siteUrl).origin) return null; return a.pathname.startsWith("/kites/"); }']],
  ])("nothing through %s", (_, source) => {
    expect(found(check(source.join("\n")))).toEqual([]);
  });
});

it("a comparison in a function counts for the names written there, a parameter among them", () => {
  const source = "function open(pasted, siteUrl) { if (pasted.origin !== new URL(siteUrl).origin) return null; " +
    "return pasted.pathname.startsWith(\"/kites/\"); }";
  expect(found(check(source))).toEqual(["+ src/read.ts:1 open /kites/"]);
});

it("the text of a URL that is assigned later is an address of that system", () => {
  const body = 'const raw = other; let url; try { url = new URL(raw); } catch { return null; } ' +
    'if (url.origin !== new URL(siteUrl).origin) return null; return raw.includes("/kites/");';
  expect(paths(body)).toEqual(["/kites/"]);
});

describe("a regular expression that is plain text from start to end", () => {
  it.each([
    ["written there", "return /\\/kites\\/view/.test(siteUrl);", "/kites/view"],
    ["between ^ and $", "return /^\\/kites\\/view$/.test(siteUrl);", "/kites/view"],
    ["with an escaped dot", "return siteUrl.match(/\\/kites\\.php$/);", "/kites.php"],
    ["from a text", 'return new RegExp("^/kites/view").test(siteUrl);', "/kites/view"],
    ["from a template of constants", 'const BASE = "/kites"; return new RegExp(`^${BASE}/view`).test(siteUrl);', "/kites/view"],
    ["from a joined text of constants", 'const BASE = "/kites"; return RegExp(BASE + "/view").exec(siteUrl);', "/kites/view"],
    ["kept in a const", 'const re = new RegExp("^/kites/view"); return re.test(siteUrl);', "/kites/view"],
  ])("a path of the connected system fails: %s", (_, body, path) => {
    expect(paths(body)).toEqual([path]);
  });

  it.each([
    ["core's route", "return /^\\/api\\/flight$/.test(siteUrl);"],
    ["the beginning of core's route after ^", "return /^\\/api\\/kites\\//.test(siteUrl);"],
    ["another value", "return /\\/kites\\/view/.test(other);"],
    ["a text without a leading slash", "return /kites\\/view/.test(siteUrl);"],
  ])("passes: %s", (_, body) => {
    expect(paths(body)).toEqual([]);
  });

  // Next stage: what an expression can match is not read.
  it.each([
    ["a group", "return /\\/(kites)\\/view/.test(siteUrl);"],
    ["a choice", "return /\\/kites\\/view|\\/kites\\/edit/.test(siteUrl);"],
    ["an optional part", "return /\\/kites\\/view\\/?$/.test(siteUrl);"],
    ["a repeated part", "return /\\/kites\\/+view/.test(siteUrl);"],
    ["a class", "return /\\/kites\\/[^/]+/.test(siteUrl);"],
    ["a class escape", "return /\\/kites\\/\\d/.test(siteUrl);"],
    ["a wildcard", "return /\\/kites./.test(siteUrl);"],
    ["a template with a part that is not written", "return new RegExp(`^/kites/${other}`).test(siteUrl);"],
    ["a joined text with a part that is not written", 'return new RegExp("^/kites/" + other).test(siteUrl);'],
  ])("is not read: %s", (_, body) => {
    expect(paths(body)).toEqual([]);
  });
});

describe("a text that is written in parts", () => {
  it.each([
    ["a text in a substitution", 'return siteUrl.endsWith(`/kites/${"view"}`);', "/kites/view"],
    ["a text in a substitution of a RegExp", 'return new RegExp(`^/kites/${"view"}`).test(siteUrl);', "/kites/view"],
    ["a template in a template", 'return siteUrl.endsWith(`/kites/${`vi${"ew"}`}`);', "/kites/view"],
    ["a constant of a template", 'const BASE = `/${"kites"}`; return siteUrl.endsWith(`${BASE}/view`);', "/kites/view"],
    ["a template in front of a +", 'return siteUrl.endsWith(`/kites/${"view"}` + "/index");', "/kites/view/index"],
    ["an empty text before the address in a template", 'return `${""}${siteUrl}/kites/view`;', "/kites/view"],
    ["an empty text before the address in a +", 'return "" + siteUrl + "/kites/view";', "/kites/view"],
    ["an empty text in the name of an address", 'const base = `${siteUrl}${""}`; return base + "/kites/view";', "/kites/view"],
    ["a list frozen and kept in a const", 'const PAGES = Object.freeze(["/kites/view"]); return PAGES.includes(new URL(siteUrl).pathname);', "/kites/view"],
    ["an empty text put together before the address", 'const NONE = `${""}`; return NONE + siteUrl + "/kites/view";', "/kites/view"],
    ["an empty text of a const before the address", 'const NONE = ""; return NONE + siteUrl + "/kites/view";', "/kites/view"],
    ["a value between written parts", 'const BASE = "/kites"; return siteUrl.endsWith(`${BASE}/${other}` + "/view");', "/kites/${}/view"],
    ["an empty text added to the name of an address", 'const base = siteUrl + ""; return base + "/kites/view";', "/kites/view"],
  ])("a path of the connected system fails: %s", (_, body, path) => {
    expect(paths(body)).toEqual([path]);
  });

  it.each([
    ["core's route with a text in a substitution", 'return siteUrl.endsWith(`/api/${"flight"}`);'],
    ["core's route with a text and a value in substitutions", 'return siteUrl.endsWith(`/api/${"kites"}/${other}`);'],
    ["two slashes from a constant", 'const HOST = "//"; return siteUrl.startsWith(`${HOST}example`);'],
    ["two slashes from a constant before a value", 'const HOST = "//"; return siteUrl.includes(`${HOST}example/${other}`);'],
    ["two slashes from two texts", 'return siteUrl.startsWith("/" + "/example");'],
    ["two slashes from two substitutions", 'return siteUrl.startsWith(`${"/"}${"/"}example`);'],
    ["two slashes behind an empty text", 'return siteUrl.startsWith(`${""}//example`);'],
    ["two slashes of a RegExp from a constant", 'const HOST = "//"; return new RegExp(`^${HOST}example`).test(siteUrl);'],
    ["an origin with an empty text added", 'const at = new URL(siteUrl).origin + ""; return at.includes("/kites/");'],
    ["an origin in a template with an empty text", 'const at = `${new URL(siteUrl).origin}${""}`; return at.includes("/kites/");'],
  ])("passes: %s", (_, body) => {
    expect(paths(body)).toEqual([]);
  });
});

// Every form that leaves a value as it is, in every pair and both orders: none hides a list, a table or a text.
describe("a value behind two forms", () => {
  const forms = [
    ["brackets", (x) => `(${x})`],
    ["as", (x) => `(${x}) as unknown`],
    ["satisfies", (x) => `(${x}) satisfies unknown`],
    ["a type assertion", (x) => `<unknown>(${x})`],
    ["!", (x) => `(${x})!`],
    ["Object.freeze", (x) => `Object.freeze(${x})`],
    ["the name of a const"],
  ];
  const pairs = forms.flatMap((inner) => forms.map((outer) => [inner, outer]));

  /** One function per pair, each on its own line, that uses `value` behind the pair. */
  const source = (value, use) => pairs.map((pair, id) => {
    const consts = [];
    let behind = value;
    for (const [step, [, form]] of pair.entries()) {
      if (form) behind = form(behind);
      else {
        consts.push(`const V${id}_${step} = ${behind};`);
        behind = `V${id}_${step}`;
      }
    }
    return `function f${id}(siteUrl) { ${consts.join(" ")} ${use(behind, id)} }`;
  }).join("\n");

  const positions = [
    ["a list", '["/kites/view"]', '["/api/flight"]', "/kites/view",
      (x) => `return (${x}).includes(new URL(siteUrl).pathname);`],
    ["a text", '"/kites/view"', '"/api/flight"', "/kites/view", (x) => `return siteUrl.endsWith(${x});`],
    ["a part of a template", '"/kites"', '"/api"', "/kites/flight", (x) => "return siteUrl.endsWith(`${" + x + "}/flight`);"],
    ["a part of a +", '"/kites"', '"/api"', "/kites/flight", (x) => `return siteUrl.endsWith(${x} + "/flight");`],
    ["a regular expression", "/\\/kites\\/view/", "/\\/api\\/flight/", "/kites/view", (x) => `return (${x}).test(siteUrl);`],
    ["a table", '{ open: "/kites/view" }', '{ open: "/api/flight" }', "/kites/view",
      (x, id) => `const PAGES${id} = ${x};`],
    ["a value of a table", '"/kites/view"', '"/api/flight"', "/kites/view", (x, id) => `const PAGES${id} = { open: ${x} };`],
    ["an object in a table", '{ open: "/kites/view" }', '{ open: "/api/flight" }', "/kites/view",
      (x, id) => `const PAGES${id} = { kite: ${x} };`],
  ];

  it.each(positions)("%s is read", (_, refused, accepted, path, use) => {
    const lines = found(check(source(refused, use)));
    const reported = new Set(lines.map((line) => Number(line.split(":")[1].split(" ")[0])));
    expect(pairs.filter((_, i) => !reported.has(i + 1)).map(([a, b]) => `${a[0]}, then ${b[0]}`)).toEqual([]);
    expect(lines.filter((line) => !line.endsWith(` ${path}`))).toEqual([]);
    expect(lines).toHaveLength(pairs.length);
    expect(found(check(source(accepted, use)))).toEqual([]);
  });

  it.each([
    ["consts that name each other", "const a = b; const b = a; return a.includes(new URL(siteUrl).pathname);"],
    ["a template that holds itself", "const t = `${t}/kites`; return siteUrl.endsWith(t);"],
    ["a table that holds itself", "const PAGES = { open: PAGES }; return PAGES;"],
    ["an alias of a table of a core path", 'const RAW = { open: "/api/flight" }; const PAGES = RAW; return PAGES;'],
  ])("ends on %s", (_, body) => {
    expect(paths(body)).toEqual([]);
  });
});

describe("an origin kept under a name", () => {
  it("a helper that joins an origin and a path name gives no origin", () => {
    const body = 'const at = resolveUrl(new URL(siteUrl).origin, new URL(siteUrl).pathname); return at.includes("/kites/");';
    expect(paths(body)).toEqual(["/kites/"]);
  });

  const origin = "new URL(siteUrl).origin";
  it.each([
    ["a const", `const at = ${origin}; return at.includes("/kites/");`],
    ["compared as a whole", `const at = ${origin}; return at === "/kites/view";`],
    ["taken out of the URL", 'const { origin } = new URL(siteUrl); return origin.includes("/kites/");'],
    ["taken out under another name", 'const { origin: at } = new URL(siteUrl); return at.includes("/kites/");'],
    ["taken out by an assignment", 'let at = ""; ({ origin: at } = new URL(siteUrl)); return at.includes("/kites/");'],
    ["a name of a name", `const first = ${origin}; const at = first.toLowerCase(); return at.startsWith("/kites/");`],
    ["a template of the origin", `const at = \`\${${origin}}\`; return at.includes("/kites/");`],
    ["with a default", `const at = ${origin} ?? ""; return at.includes("/kites/");`],
    ["with another scheme", `const at = ${origin}.replace(/^https:/, "wss:"); return at.includes("/kites/");`],
    ["under a regular expression", `const at = ${origin}; return /\\/kites\\//.test(at);`],
    ["a case", `const at = ${origin}; switch (at) { case "/kites/view": return 1; }`],
    ["a list", `const at = ${origin}; return ["/kites/view"].includes(at);`],
    ["given again from the address", 'let at = siteUrl; at = new URL(at).origin; return at.includes("/kites/");'],
    ["through a helper", `const at = normalizeUrl(${origin}); return at.includes("/kites/");`],
    ["through String", `const at = String(${origin}); return at.includes("/kites/");`],
    ["made a URL again", `const at = new URL(${origin}); return at.href.includes("/kites/");`],
    ["given to two names", `let at = ""; let first = ""; first = at = ${origin}; return first.includes("/kites/");`],
  ])("%s passes", (_, body) => {
    expect(paths(body)).toEqual([]);
  });

  it("an origin handed to a function of the file passes", () => {
    const outside = 'function reads(at) { return at.includes("/kites/"); }';
    expect(found(check(`${outside}\nfunction open(siteUrl) { return reads(${origin}); }`))).toEqual([]);
  });

  it.each([
    ["an origin with the path name behind it", `const at = ${origin} + new URL(siteUrl).pathname; return at === "/kites/view";`, "/kites/view"],
    ["the path name under a name", 'const at = new URL(siteUrl).pathname; return at.startsWith("/kites/");', "/kites/"],
    ["a URL that only shares the origin", `const pasted = other; if (pasted.origin !== ${origin}) return null; return pasted.includes("/kites/");`, "/kites/"],
  ])("%s still fails", (_, body, path) => {
    expect(paths(body)).toEqual([path]);
  });
});

// The second file of the cases below, and the import of it.
const KINDS = {
  "src/kinds.ts": 'export const Kind = { View: "view" } as const;\nexport const PAGES_THERE = { view: "/kites" };\nexport const LIST_THERE = ["/kites"];',
};
const IMPORTS = 'import { Kind, LIST_THERE, PAGES_THERE } from "./kinds";';

describe("a member of a table or a list as the compared text", () => {
  // The rule for path tables reports none of these tables, so only the comparison is reported.
  const held = `${IMPORTS} const PAGES = { view: "/kites", flight: "/api/flight", old: { list: "/boats" }, all: ["/kites", "/api/flight"] };
const LIST = ["/kites", "/api/flight"]; const RULES = [{ path: "/kites" }, { path: "/api/flight" }]; const FLIGHTS = ["/api/flight"];`;
  const at = "new URL(siteUrl).pathname";

  it.each([
    ["a member in a text method", `return ${at}.startsWith(PAGES.view);`, ["/kites"]],
    ["a member in a case", `switch (${at}) { case PAGES.view: return 1; }`, ["/kites"]],
    ["a member of an inner table", `return ${at} === PAGES.old.list;`, ["/boats"]],
    ["a member under a second name", `const page = PAGES.view; return ${at} === page;`, ["/kites"]],
    ["includes on a list in a table", `return PAGES.all.includes(${at});`, ["/kites"]],
    ["a list method on a list written there", `return ["/kites", "/boats"].every((path) => ${at} !== path);`, ["/kites", "/boats"]],
    ["a property of each member in a list method", `return RULES.some((rule) => ${at} === rule.path);`, ["/kites"]],
    ["a property of each member in a loop", `for (const rule of RULES) if (${at} === rule.path) return 1;`, ["/kites"]],
    ["a loop with a variable declared before it", `let path; for (path of LIST) if (${at} === path) return 1;`, ["/kites"]],
    ["a loop with a variable that has a value before it", `let path = ""; for (path of LIST) { if (${at} === path) return 1; }`, ["/kites"]],
    ["a property of each member in a loop with a variable declared before it", `let rule; for (rule of RULES) if (${at} === rule.path) return 1;`, ["/kites"]],
    ["a number as the key, read through a const", `const FIRST = 1; const TABLE = { 0: "/kites", 1: "/boats" }; return ${at} === TABLE[FIRST];`, ["/boats"]],
    ["a const as the key, read by its text", `const VIEW = "view"; const TABLE = { view: "/boats", [VIEW]: "/kites" }; return ${at} === TABLE.view;`, ["/kites"]],
    ["a member of another table as the key", `const KIND = { view: "v" }; const TABLE = { v: "/boats", [KIND.view]: "/kites" }; return ${at} === TABLE[KIND.view];`, ["/kites"]],
    ["a function declaration given by its name", `function matches(path) { return ${at} === path; } return LIST.some(matches);`, ["/kites"], "matches"],
    ["a function in a const given by its name", `const matches = (path) => ${at} === path; return LIST.find(matches);`, ["/kites"], "matches"],
  ])("%s fails", (_, body, expected, name = "open") => {
    const lines = found(check(`${held}\nfunction open(siteUrl, other) {\n${body}\n}`, KINDS));
    expect(lines.map((line) => line.split(` ${name} `)[1]).sort()).toEqual([...expected].sort());
  });

  it.each([
    ["a member that core serves", `return ${at} === PAGES.flight;`],
    ["a list of paths that core serves", `return FLIGHTS.some((path) => ${at}.startsWith(path));`],
    ["a value that is no connected address", "return LIST.some((path) => other.pathname.startsWith(path)) || other.pathname === PAGES.view;"],
    ["a member that is not there", `return ${at} === PAGES.none || ${at} === LIST[9] || ${at} === LIST.first;`],
    ["a table and a list imported from another file", `return ${at} === PAGES_THERE.view || LIST_THERE.some((path) => ${at} === path);`],
    ["a variable declared before a loop and read behind it", `let path; for (path of LIST) other(path); return ${at} === path;`],
    ["a variable declared before a loop and set in it too", `let path; for (path of LIST) { path = other; if (${at} === path) return 1; }`],
    ["a variable declared before a loop and added to in it", `let path; for (path of LIST) { path += other; if (${at} === path) return 1; }`],
    ["a variable declared before a loop and taken out of a value in it", `let path; for (path of LIST) { ({ path } = other); if (${at} === path) return 1; }`],
    ["a variable declared before two loops", `let path; for (path of other) other(path); for (path of LIST) if (${at} === path) return 1;`],
    ["a function given to concat", `const matches = (path) => ${at} === path; return LIST.concat(matches);`],
    ["the first parameter of a function given to reduce", `return LIST.reduce((path) => ${at} === path, other);`],
    ["the second parameter of a function given to some", `return LIST.some((path, index) => ${at} === index);`],
    ["a name that an inner function takes for a served list", `return LIST.some((path) => FLIGHTS.some((path) => ${at} === path));`],
    ["a table and a list that hold themselves with three dots", `const RING = { ...RING, a: other }; const ROW = [...ROW]; return ${at} === RING[other] || ROW.includes(${at});`],
    ["a member that stands for itself", `const RING = { next: RING.next }; return ${at} === RING.next;`],
  ])("%s passes", (_, body) => {
    expect(paths(body, held, KINDS)).toEqual([]);
    // The same body with a member that fails: the case is read.
    expect(paths(`if (${at} === LIST[0]) return 0; ${body}`, held, KINDS)).toEqual(["/kites"]);
  });
});

// A key that the file shows is sure, and so is a place in front of the first `...`. Every other value can stand
// under every key, and in a list at every place from the first `...` on. A sure key takes the place of the same
// key before it.
describe("which members of a table or a list a comparison reads", () => {
  const held = `${IMPORTS} const view = "/kites"; const OLD = { list: "/boats", view: "/kites" };
const TABLES = { a: { view: "/kites" }, b: { view: "/boats" } }; const GROUPS = { a: ["/api/flight", "/kites"], b: ["/boats"] };`;
  const at = "new URL(siteUrl).pathname";
  const K = "/kites", B = "/boats", C = "/cars";
  const tables = [
    // [form, table, read under the key view, read under a key that is not shown]
    ["shown keys", '{ view: "/kites", list: "/boats" }', [K], [K, B]],
    ["the short form", '{ view, list: "/boats" }', [K], [K, B]],
    ["one key twice", '{ view: "/kites", view: "/boats" }', [B], [B]],
    ["three dots", "{ ...OLD }", [K, B], [K, B]],
    ["three dots, then the same key", '{ ...OLD, view: "/api/flight" }', [], [B]],
    ["three dots, then a method under the same key", "{ ...OLD, view() {} }", [], [B]],
    ["three dots, then another key", '{ ...OLD, more: "/cars" }', [K, B], [K, B, C]],
    ["a key, then three dots", '{ view: "/cars", ...OLD }', [C, K, B], [C, K, B]],
    ["three dots of one of two tables", "{ ...TABLES[other] }", [K, B], [K, B]],
    ["three dots of a parameter", '{ ...other, view: "/kites", list: "/boats" }', [K], [K, B]],
    ["a choice as the key", '{ [other ? "more" : "view"]: "/kites", list: "/boats" }', [K], [K, B]],
    ["an imported key", '{ [Kind.View]: "/kites", list: "/boats" }', [K], [K, B]],
    ["an imported key, then a shown key", '{ [Kind.View]: "/kites", view: "/api/flight" }', [], [K]],
    ["a shown key, then an imported key", '{ view: "/api/flight", [Kind.View]: "/kites" }', [K], [K]],
  ];
  const lists = [
    // [form, list, read at place 0, at place 1, at every place]
    ["elements", '["/kites", "/boats"]', [K], [B], [K, B]],
    ["an element, then three dots", '["/cars", ...GROUPS.a]', [C], [K], [C, K]],
    ["three dots, then an element", '[...GROUPS.a, "/cars"]', [K, C], [K, C], [K, C]],
    ["three dots of one of two lists", "[...GROUPS[other]]", [K, B], [K, B], [K, B]],
    ["three dots of a parameter, then an element", '[...other, "/kites"]', [K], [K], [K]],
  ];
  const read = (value, body) => paths(`const HELD = ${value}; ${body}`, held, KINDS).sort();

  it.each(tables)("a table with %s", (_, table, known, notShown) => {
    expect(read(table, `return ${at} === HELD.view;`)).toEqual([...known].sort());
    expect(read(table, `return ${at} === HELD["view"];`)).toEqual([...known].sort());
    expect(read(table, `return ${at} === HELD[other];`)).toEqual([...notShown].sort());
    expect(read(table, `return ${at} === HELD[Kind.View];`)).toEqual([...notShown].sort());
  });

  it.each(lists)("a list with %s", (_, list, first, second, every) => {
    expect(read(list, `return ${at} === HELD[0];`)).toEqual([...first].sort());
    expect(read(list, `return ${at} === HELD[1];`)).toEqual([...second].sort());
    expect(read(list, `return ${at} === HELD[other];`)).toEqual([...every].sort());
    expect(read(list, `return HELD.includes(${at});`)).toEqual([...every].sort());
    expect(read(list, `return HELD.some((path) => ${at} === path);`)).toEqual([...every].sort());
    expect(read(list, `for (const path of HELD) if (${at} === path) return 1;`)).toEqual([...every].sort());
  });

  // Where a key comes from, and the paths that `KEYED` then gives. Its member `old` is the one that a known key leaves out.
  const keyed = 'const KEYED = { a: "/kites", b: "/boats", old: "/cars" }; const KEYS = ["a", "b"] as const;';
  it.each([
    ["a loop over a list written there", `for (const key of ["a", "b"] as const) if (${at} === KEYED[key]) return 1;`, [K, B]],
    ["a loop over a list in a const", `for (const key of KEYS) if (${at} === KEYED[key]) return 1;`, [K, B]],
    ["a list method", `return KEYS.some((key) => ${at} === KEYED[key]);`, [K, B]],
    ["a list with a key that the table does not have", `for (const key of ["a", "none"]) if (${at} === KEYED[key]) return 1;`, [K]],
    ["a member of a list at a place that is not shown", `return ${at} === KEYED[KEYS[other]];`, [K, B]],
    ["a choice between two texts", `return ${at} === KEYED[other ? "a" : "b"];`, [K, B]],
    ["a const that holds a choice between two texts", `const key = other ? "a" : "b"; return ${at} === KEYED[key];`, [K, B]],
    ["a choice between a text and a parameter", `return ${at} === KEYED[other ? "a" : other];`, [K, B, C]],
    ["a loop that takes a value apart by the key", `let kept; for (const key of KEYS) { ({ [key]: kept } = other); if (${at} === KEYED[key]) return kept; }`, [K, B]],
    ["a let", `let key = "a"; return ${at} === KEYED[key];`, [K, B, C]],
    ["a list with three dots of a parameter", `for (const key of ["a", ...other]) if (${at} === KEYED[key]) return 1;`, [K, B, C]],
    ["a list with a parameter in it", `for (const key of ["a", other]) if (${at} === KEYED[key]) return 1;`, [K, B, C]],
    ["a table with three dots of a parameter", `const NAMES = { ...other, first: "a" }; return ${at} === KEYED[NAMES[other]];`, [K, B, C]],
    ["a property of a table and of a parameter", `for (const names of [{ first: "a" }, other]) if (${at} === KEYED[names.first]) return 1;`, [K, B, C]],
    ["a loop that sets its variable again", `for (let key of KEYS) { key = other; if (${at} === KEYED[key]) return 1; }`, [K, B, C]],
    ["a function that is called with another value too", `const is = (key) => ${at} === KEYED[key]; return KEYS.some(is) || is(other);`, [K, B, C], "is"],
    ["a function that a second, unknown list gets too", `const is = (key) => ${at} === KEYED[key]; return KEYS.some(is) || other.some(is);`, [K, B, C], "is"],
  ])("a key from %s", (_, body, expected, name = "open") => {
    const lines = found(check(`${keyed}\nfunction open(siteUrl, other) {\n${body}\n}`));
    expect(lines.map((line) => line.split(` ${name} `)[1]).sort()).toEqual([...expected].sort());
  });

  it.each([
    ["exported where it stands", "export const is = (key) => PATH === KEYED[key];"],
    ["exported by its name", "const is = (key) => PATH === KEYED[key]; export { is };"],
    ["handed to other code", "const is = (key) => PATH === KEYED[key]; keep(is);"],
  ])("a key from a list method whose function is %s", (_, source) => {
    const lines = found(check(`${keyed} ${source.replace("PATH", at)} KEYS.some(is);`));
    expect(lines.map((line) => line.split(" is ")[1]).sort()).toEqual([K, B, C].sort());
  });

  it("several known places of a list", () => {
    expect(read('["/kites", "/boats", "/cars"]', `for (const at of [0, 1]) if (new URL(siteUrl).pathname === HELD[at]) return 1;`)).toEqual([B, K]);
  });

  it("a list with three dots under a name that is no place", () => {
    expect(read("[...GROUPS.a]", `return ${at} === HELD.first;`)).toEqual([]);
  });
});
