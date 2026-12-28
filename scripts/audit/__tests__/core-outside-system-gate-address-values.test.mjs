import { describe, expect, it } from "vitest";
import { ALLOW_REL, GATE_REL, RECORDED_REL, runCheck } from "../core-outside-system-gate.mjs";
import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const rule = "connected-address-path";
const stage = "connected-address-path-stage";
const entry = { file: "src/read.ts", name: "open", path: "/kites/view", issue: "cinatra#1" };

function tree(version, paths, source) {
  return {
    "package.json": { name: "core", dependencies: {} },
    [GATE_REL]: "// fixture",
    [ALLOW_REL]: {
      categories: { own: "core itself" }, dependencies: {}, "first-party-endpoint-files": {},
      "project-tooling-calls": [], "install-scripts": [],
    },
    [RECORDED_REL]: {
      dependencies: [], "fixed-outside-host-in-call-stage": 3, "fixed-outside-host-in-call": [],
      [stage]: version, [rule]: paths, "fixed-outside-host-in-script": [], "fixed-outside-host-in-shell-script": [],
    },
    "src/app/api/flight/route.ts": "",
    "src/app/api/health/route.ts": "",
    "src/app/agents/page.tsx": "",
    "src/app/agents/executions/page.tsx": "",
    "src/app/wp-json/route.ts": "",
    [entry.file]: source,
  };
}

function check(source, baseStage, headStage, paths) {
  const fixture = makeFloorRepo({ base: tree(baseStage, [], ""), head: tree(headStage, paths, source) });
  try {
    return runCheck({ repoRoot: fixture.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  } finally {
    fixture.cleanup();
  }
}

describe("connected address values", () => {
  const bases = [
    ["plain", "", false],
    ["trailing slash", "/agents/", false],
    ["query", "/agents?q", false],
    ["fragment", "/agents#f", false],
    ["trimmed address", "", true],
    ["trimmed path", "/agents/", true],
  ];
  const joins = [
    ['base + "/executions"', (base) => new URL(base + "/executions")],
    ['`${base}/executions`', (base) => new URL(`${base}/executions`)],
    ['new URL("executions", base)', (base) => new URL("executions", base)],
    ['new URL("/executions", base)', (base) => new URL("/executions", base)],
  ];
  const cases = bases.flatMap(([label, suffix, trim]) => {
    const expression = suffix ? `siteUrl + "${suffix}"` : "siteUrl";
    const initializer = trim ? `trimTrailingSlashes(${expression})` : expression;
    const value = "https://site.example" + suffix;
    const base = trim ? value.replace(/\/+$/, "") : value;
    const uses = [...joins];
    if (label === "query") {
      uses.push(['new URL(base).pathname + "/kites"', (base) => new URL(new URL(base).pathname + "/kites", base)]);
    }
    return uses.map(([join, build]) => [label, join, initializer, !suffix, build(base).pathname]);
  });

  it.each(cases)("%s with %s", (_, join, initializer, isAddress, path) => {
    const r = check(`function open() { const base = ${initializer};\nreturn ${join}; }`, 4, 4, []);
    const served = ["/agents", "/agents/executions"].includes(path);
    const expected = isAddress && !served;
    if (expected) expect(r.lines.join("\n")).toContain(`src/read.ts:2 open ${path}`);
    expect(r.counts.pathFindings).toBe(expected ? 1 : 0);
    expect(r.ok).toBe(!expected);
  });

  it.each([
    ["helper", '`${trimEndSlashes(siteUrl)}/kites/view`', `
      cacheKey(siteUrl) + "/other";
      probe(siteUrl) + "/other";
      normalizeRoot(other, siteUrl) + "/other";
      trimEndSlashes(siteUrl) + "/api/flight";`],
    ["method", 'tools["normaliseRoot"](row.serverUrl!, opts) + "/kites/view"', 'check(siteUrl) + "/other"'],
    ["constant", 'const base = stripSlash(instanceUrl); base + "/kites/view"', `
      function inner(base) { return base + "/other" }
      function local() { if (x) { var base = siteUrl } return base + "/other" }
      { let base = siteUrl; base + "/other" }
      { const base = other; base + "/other" }
      { const { nested: [base] } = row; base + "/other" }
      { function base() {} base + "/other" }
      { class base {} base + "/other" }
      try {} catch (base) { base + "/other" }
      const a = b, b = a, self = self;
      a + "/other"; self + "/other";`],
    ["template suffix", 'const root = `${siteUrl ?? other}${suffix}`; new URL("/kites/view", root)',
      'const skip = tag`${siteUrl}`; skip + "/other"', null],
    ["addition constant", 'const base = siteUrl + "/agents"; base + "/api/health"',
      'trimTrailingSlashes(base) + "/kites/view"', null],
    ["path through a parsed address", 'const root = (serverUrl || other) + "/agents"; new URL(root).href + "/kites"',
      'new URL(root).origin + "/kites"', null],
    ["template with a path", 'const root = `${siteUrl}/wp-json`; `${root}/kites`', "", null],
    ["relative URL", 'const root = siteUrl + "/agents/executions"; new URL("kites", root)', "", null],
    ["limit on an unknown path", 'const root = (serverUrl || other) + suffix; root + "/kites/view"',
      'const skip = other + siteUrl; skip + "/other"', null],
    ["computed method name", 'const base = siteUrl; class C { [base + "/kites/view"](base: string) {} }',
      "", '[base + "/kites/view"] /kites/view'],
    ["parameter default", 'const base = siteUrl; function read(x = base + "/kites/view") { const base = other }',
      "", "read /kites/view"],
    ["earlier parameter", 'const base = siteUrl; function read(base: string, x = base + "/kites/view") {}',
      "", null],
    ["the join at the declaration", 'const base = siteUrl + "/kites/view"',
      'base + ""; base + "?q"; `${base}#top`; new URL("?q", base)'],
    ["origin", 'const base = parseHttpUrl(siteUrl); new URL("/kites/view", base.origin)',
      'new URL("/other", parseHttpUrl(other).origin)'],
    ["pathname", 'parseHttpUrl(row.siteUrl)["pathname"] + "/kites/view"',
      'parseHttpUrl(row.other)["pathname"] + "/other"'],
    ["URL with one argument", 'new URL(siteUrl).origin + "/kites/view"', "", null],
    ["URL with two arguments", 'new URL(siteUrl, other).origin + "/kites/view"', "", null],
    ["href", 'parseHttpUrl(siteUrl).href + "/kites/view"', "", null],
    ["hostname", 'parseHttpUrl(siteUrl).hostname + "/kites/view"', "", null],
    ["parsed URL", 'new URL("/kites/view", new URL(siteUrl)["origin"])', `
      const parsed = new URL(siteUrl);
      const base = parsed.origin;
      base + "/other"; parsed + "/other";
      new URL(siteUrl).href + "/other";
      new URL(siteUrl).toString() + "/other";
      parsed.hostname + "/other"; parsed.host + "/other"; parsed.search + "/other";
      parsed.port + "/other"; parsed.protocol + "/other";
      new URL(siteUrl, other).href + "/other";
      new URL(siteUrl, other).pathname + "/other";
      new URL(siteUrl, other).toString() + "/other";
      new globalThis.URL(siteUrl).origin + "/other";`, null],
    ["parse helper", 'const base = parseRoot(siteUrl); `${base.trim()}/kites/view`',
      'new URL("/other", base.hostname)'],
    ["string conversion", 'String(siteUrl) + "/kites/view"',
      'StringKey(siteUrl) + "/other"'],
  ])("checks %s", (_, source, accepted, expected = "open /kites/view") => {
    const r = check(`function open() { ${source}; ${accepted} }`, 4, 4, []);
    if (expected) expect(r.lines.join("\n")).toContain(`src/read.ts:1 ${expected}`);
    expect(r.counts.pathFindings).toBe(expected ? 1 : 0);
    expect(r.ok).toBe(!expected);
  });
});

describe("connected address stage", () => {
  const source = 'function open() { return resolveRoot(siteUrl) + "/kites/view" }';

  it.each([undefined, 3])("allows new paths once at base stage %s", (version) => {
    const r = check(source, version, 4, [entry]);
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.counts.pathRecorded).toBe(1);
    expect(r.lines.filter((line) => line.includes(rule) && line.includes("not compared"))).toHaveLength(1);
  });

  it.each([4, 5])("rejects new paths at base stage %i", async (version) => {
    const gate = await import("../core-outside-system-gate.mjs");
    const r = check(source, version, 4, [entry]);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("open @ src/read.ts /kites/view (new)");
    expect(r.counts.pathRecorded).toBe(1);
    expect(gate.PATH_RULE_STAGE).toBe(4);
  });

  it.each([undefined, 1, 3, 5])("rejects head stage %s", (version) => {
    const r = check(source, 4, version, [entry]);
    expect(r.lines.join("\n")).toContain(`"${stage}" must be 4`);
    expect(r.ok).toBe(false);
  });
});
