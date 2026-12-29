import { describe, expect, it } from "vitest";
import { ALLOW_REL, GATE_REL, PATH_RULE_STAGE, RECORDED_REL, runCheck } from "../core-outside-system-gate.mjs";
import { envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const rule = "connected-address-path";

function check(source) {
  const tree = {
    "package.json": { name: "core", dependencies: {} },
    [GATE_REL]: "// fixture",
    [ALLOW_REL]: {
      categories: { own: "core itself" }, dependencies: {}, "first-party-endpoint-files": {},
      "project-tooling-calls": [], "install-scripts": [],
    },
    [RECORDED_REL]: {
      dependencies: [], "fixed-outside-host-in-call-stage": 3, "fixed-outside-host-in-call": [],
      [`${rule}-stage`]: 6, [rule]: [], "fixed-outside-host-in-script": [], "fixed-outside-host-in-shell-script": [],
    },
    "src/app/api/flight/route.ts": "",
    "src/app/api/kites/[id]/route.ts": "",
    "src/app/api/kites/[id]/edit/route.ts": "",
    "src/read.ts": source,
  };
  const fixture = makeFloorRepo({ base: tree, head: tree });
  try {
    return runCheck({ repoRoot: fixture.root, env: envWithoutBase() });
  } finally {
    fixture.cleanup();
  }
}

const found = (result) =>
  result.lines.join("\n").split("\n").map((line) => line.trim()).filter((line) => line.startsWith("+ src/read.ts"));

/** The paths the rule reports in one function that has the saved address `siteUrl`. */
const paths = (body, outside = "") =>
  found(check(`${outside}\nfunction open(siteUrl, other) {\n${body}\n}`)).map((line) => line.split(" open ")[1]);

it("is stage 6", () => expect(PATH_RULE_STAGE).toBe(6));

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
    ["search", "return new URL(siteUrl).href.search(/[/]kites/);", "/kites"],
    ["replace", "return siteUrl.replace(/\\/kites\\/view\\/?$/, \"\");", "/kites/view"],
    ["split", "return siteUrl.toString().split(/\\/kites\\/?/)[0];", "/kites"],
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
    ["a scheme", "return /^https?:\\/\\//i.test(siteUrl);"],
    ["a text that is no path", "return siteUrl.startsWith(\"http://\") || siteUrl.includes(\"//\") || siteUrl === \"\";"],
    ["a slash only", "return new URL(siteUrl).pathname !== \"/\";"],
    ["another value in the expression", "return /\\/kites\\/view/.test(other.pathname);"],
    ["the beginning of core's route", "return new URL(siteUrl).pathname.startsWith(\"/api/kites/\");"],
    ["core's route after ^", "return /^\\/api\\/flight/.test(new URL(siteUrl).pathname);"],
    ["the beginning of core's route after ^", "return /^\\/api\\/kites\\//.test(new URL(siteUrl).pathname);"],
    ["a host after the scheme", "return siteUrl.replace(/^https?:\\/\\/www\\./, \"\");"],
    ["a host in the expression", "return /^https?:\\/\\/localhost(:\\d+)?/.test(siteUrl);"],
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

  it("an address compared with an address and a path is a join", () => {
    expect(paths('return other === siteUrl + "/kites/view";')).toEqual(["/kites/view"]);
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
  ])("is an address of that system: %s", (guard) => {
    expect(found(check(read(guard)))).toEqual(["+ src/read.ts:12 reduce /kites/view/"]);
  });

  it.each([
    "",
    "if (pasted.origin !== window.location.origin) return null;",
    'if (pasted.origin === "null") return null;',
    "if (pasted.host !== site.host) return null;",
  ])("is none without that comparison: %s", (guard) => {
    expect(found(check(read(guard)))).toEqual([]);
  });
});

describe("a regular expression made from a template or a joined text", () => {
  it.each([
    ["a template", "return new RegExp(`^/kites/${other}`).test(siteUrl);", "/kites/${}"],
    ["a joined text", 'return new RegExp("^/kites/" + other).test(siteUrl);', "/kites/${}"],
    ["without new", "return RegExp(`/kites/view/${other}`).exec(siteUrl);", "/kites/view/${}"],
    ["a template kept in a const", "const pattern = `^/kites/${other}`; return new RegExp(pattern).test(siteUrl);", "/kites/${}"],
    ["the expression kept in a const", 'const re = new RegExp("^/kites/" + other); return re.test(siteUrl);', "/kites/${}"],
    ["given to match", "return siteUrl.match(new RegExp(`/kites/${other}`));", "/kites/${}"],
    ["a path behind an unknown part", "return new RegExp(`${other}/kites/view`).test(siteUrl);", "/kites/view"],
    ["a const inside the template", 'const BASE = "/kites"; return new RegExp(`^${BASE}/view`).test(siteUrl);', "/kites/view"],
  ])("%s fails", (_, body, path) => {
    expect(paths(body)).toEqual([path]);
  });

  it.each([
    ["core's own route with a part", "return new RegExp(`^/api/kites/${other}`).test(siteUrl);"],
    ["unknown parts only", "return new RegExp(`^${other}$`).test(siteUrl);"],
    ["a part inside a segment", "return new RegExp(`${other}kites/view`).test(siteUrl);"],
    ["another value", "return new RegExp(`^/kites/${siteUrl}`).test(other);"],
    ["core's route with a part in the middle", "return new RegExp(`^/api/kites/${other}/edit$`).test(siteUrl);"],
    ["the same, escaped and joined", "return new RegExp('^/api/kites/' + escape(other) + '/edit$').test(siteUrl);"],
    ["the same, written there", "return /^\\/api\\/kites\\/[^/]+\\/edit$/.test(siteUrl);"],
    ["the same with groups", "return /^\\/api\\/kites\\/(?<id>\\d+)\\/edit$/.test(siteUrl);"],
    ["the same with a choice", "return /^\\/api\\/kites\\/(?:red|blue)\\/edit\\/?$/.test(siteUrl);"],
    ["an unknown first segment", "return new RegExp(`^/${other}/view$`).test(siteUrl);"],
  ])("%s passes", (_, body) => {
    expect(paths(body)).toEqual([]);
  });

  it.each([
    ["a template", "return new RegExp(`^/kites/${other}/view$`).test(siteUrl);", "/kites/${}/view"],
    ["written there", "return /^\\/kites\\/[^/]+\\/view$/.test(siteUrl);", "/kites/${}/view"],
    ["two parts", "return new RegExp(`/kites/${other}/${other}/view`).test(siteUrl);", "/kites/${}/${}/view"],
  ])("a path with a part in the middle is one path: %s", (_, body, path) => {
    expect(paths(body)).toEqual([path]);
  });

  it.each([
    ["behind a host", "return /^https?:\\/\\/[^/]+\\/kites\\/view/.test(siteUrl);", "/kites/view"],
    ["behind a host that is a part", "return new RegExp(`^https?://${other}/kites/view`).test(siteUrl);", "/kites/view"],
    ["taken away behind a host", "return siteUrl.replace(/^https?:\\/\\/[^/]+\\/kites\\//, \"\");", "/kites/"],
    ["behind any text", "return /^\\/.*\\/kites\\/view$/.test(siteUrl);", "/kites/view"],
    ["behind any first segment", "return /^\\/[^/]+\\/kites\\/view$/.test(siteUrl);", "/kites/view"],
  ])("a path is read anew %s", (_, body, path) => {
    expect(paths(body)).toEqual([path]);
  });

  it.each([
    ["core's route behind a host", "return /^https?:\\/\\/[^/]+\\/api\\/flight/.test(siteUrl);"],
    ["core's route with a part behind a host", "return /^https?:\\/\\/[^/]+\\/api\\/kites\\/[^/]+\\/edit$/.test(siteUrl);"],
    ["core's route with any text in the middle", "return /^\\/api\\/kites\\/.*\\/edit$/.test(siteUrl);"],
  ])("%s passes", (_, body) => {
    expect(paths(body)).toEqual([]);
  });

  it("two segments that are not written, one behind the other, stay in one path", () => {
    expect(paths("return /^\\/kites\\/[^/]+\\/[^/]+\\/view$/.test(siteUrl);")).toEqual(["/kites/${}/${}/view"]);
  });

  it.each([
    ["two choices", "return /\\/api\\/flight|\\/kites\\/view/.test(siteUrl);", "/kites/view"],
    ["an optional path behind", "return /\\/api\\/flight\\/(?:x\\/y)?\\/kites\\//.test(siteUrl);", "/kites/"],
  ])("%s are not joined", (_, body, path) => {
    expect(paths(body)).toContain(path);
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

