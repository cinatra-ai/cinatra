// Tests for the check that the agents passthrough route names no tool of an installed
// extension (cinatra#4513). Every reading runs over a made-up tree in a temporary directory
// with made-up packages (`@example-org/...`); one suite runs the base guard in a git fixture,
// and one test runs the check over the real tree (the test of record: this file runs in the
// root suite). The check is loaded inside each test, so this file loads on a tree from before
// the check.
// red-first-expect: passthrough-extension-tool-names-gate

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const load = () => import("../passthrough-extension-tool-names-gate.mjs");
const RECORDED = "scripts/audit/passthrough-extension-tool-names-gate.recorded.json";
const GATE = "scripts/audit/passthrough-extension-tool-names-gate.mjs";
const DIR = "src/app/api/agents/passthrough";
const ROUTE = `${DIR}/route.ts`;
const ISSUE = "cinatra#4513";
const PACKAGE = "@example-org/alpha-beta-agent";

const roots = [];
const fixtures = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
  while (fixtures.length) fixtures.pop().cleanup();
});

const lock = (names) => ({ packages: names.map((packageName) => ({ packageName, resolvedSha: "a".repeat(40) })) });

/** A made-up route: a generic tool and the given admissions, one shaper table, the given extra code. */
const route = ({ admit = [], shapers = "", extra = "" } = {}) =>
  `const ALLOWED_TOOLS = new Set([\n  "objects_save",\n${admit.map((t) => `  "${t}",\n`).join("")}]);\n` +
  `const TOOL_INPUT_SHAPERS: Record<string, (raw: Record<string, unknown>) => Record<string, unknown>> = {\n` +
  `  objects_save(raw) { return raw; },\n${shapers}};\n` +
  `export function handle(body: { tool?: unknown; result_shape?: unknown; input: Record<string, unknown> }) {\n` +
  `  const tool = typeof body.tool === "string" ? body.tool : "";\n` +
  `  if (!ALLOWED_TOOLS.has(tool)) return null;\n` +
  `  const shaper = TOOL_INPUT_SHAPERS[tool];\n` +
  `  if (tool === "objects_save") return shaper?.(body.input);\n` +
  `${extra}  return body.input;\n}\n`;

function baseFiles({ entries = [], code = route(), packs = [PACKAGE], files = {} } = {}) {
  return {
    "cinatra-required-extensions.lock.json": lock(packs),
    "cinatra-dev-extensions.lock.json": lock([]),
    [RECORDED]: { note: "made up", entries },
    [ROUTE]: code,
    ...files,
  };
}

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "passthrough-extension-tool-names-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
  return root;
}

async function check(opts) {
  const g = await load();
  return g.runCheck({ repoRoot: tree(baseFiles(opts)), env: envWithoutBase() });
}
const text = (r) => r.lines.join("\n");
const entry = (position, name, count = 1, file = ROUTE) => ({ file, position, name, count, issue: ISSUE });

describe("the four positions", () => {
  it("RED: a new admission of a tool that carries a pinned package's leading words fails as a new item", async () => {
    const r = await check({ code: route({ admit: ["alpha_beta_send"] }) });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${ROUTE} :: admission set :: alpha_beta_send`);
  });

  it("a generic tool name, and a name that holds only one word of a package, is NOT an item", async () => {
    const r = await check({ code: route({ admit: ["artifact_materialize", "alpha_send", "beta_agent_send_x"] }) });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(0);
  });

  it("RED: a same-file const that an admission set lists is read as the string it holds", async () => {
    const code = `const SEND = "alpha_beta_send";\n` + route().replace(`"objects_save",\n`, `"objects_save",\n  SEND,\n`);
    const r = await check({ code });
    expect(text(r)).toContain(`+ ${ROUTE} :: admission set :: alpha_beta_send`);
  });

  it("RED: a key of the shaper table and a name assigned to it later are items", async () => {
    const code =
      route({ shapers: `  alpha_beta_send(raw) { return raw; },\n` }) +
      `TOOL_INPUT_SHAPERS.alpha_beta_parse = (raw) => raw;\nTOOL_INPUT_SHAPERS["alpha_beta_plan"] = (raw) => raw;\n`;
    const r = await check({ code });
    expect(r.ok).toBe(false);
    for (const n of ["alpha_beta_send", "alpha_beta_parse", "alpha_beta_plan"]) {
      expect(text(r)).toContain(`+ ${ROUTE} :: input shaper table :: ${n}`);
    }
  });

  it("RED: a string compared with the tool name, either side, and a case of a switch on it, are items", async () => {
    const extra =
      `  if ("alpha_beta_send" === tool) return { status: 422 };\n` +
      `  if (body.tool !== "alpha_beta_parse") void 0;\n` +
      `  switch (tool) { case "alpha_beta_plan": break; default: break; }\n`;
    const r = await check({ code: route({ extra }) });
    for (const n of ["alpha_beta_send", "alpha_beta_parse", "alpha_beta_plan"]) {
      expect(text(r)).toContain(`+ ${ROUTE} :: tool comparison :: ${n}`);
    }
  });

  it("RED: a value compared with a shape field is an item whatever its text", async () => {
    const extra = `  if (body.result_shape === "made_up_shape") return {};\n  if (body.input["_shape"] !== "other") return {};\n`;
    const r = await check({ code: route({ extra }) });
    expect(text(r)).toContain(`+ ${ROUTE} :: shape value :: made_up_shape`);
    expect(text(r)).toContain(`+ ${ROUTE} :: shape value :: other`);
  });

  it("reads every .ts file directly in the folder, not its folders and not tests", async () => {
    const helper = `const PERSIST = new Set(["alpha_beta_save"]);\nexport const isPersist = (tool: string) => PERSIST.has(tool);\n`;
    const r = await check({
      files: { [`${DIR}/helper.ts`]: helper, [`${DIR}/__tests__/x.ts`]: helper, [`${DIR}/y.test.ts`]: helper },
    });
    expect(text(r)).toContain(`+ ${DIR}/helper.ts :: admission set :: alpha_beta_save`);
    expect(text(r)).not.toContain("__tests__");
    expect(text(r)).not.toContain("y.test.ts");
  });

  it("a set or table that is not matched against the tool name, a spread and a comment are not read", async () => {
    const code =
      `const OTHER = new Set(["alpha_beta_x"]);\nconst G = ["objects_save"];\n// "alpha_beta_y"\n` +
      route().replace(`"objects_save",\n`, `"objects_save",\n  ...G,\n`) +
      `export const f = (k: string) => OTHER.has(k) || k === "alpha_beta_z";\n`;
    const r = await check({ code });
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("review 1: test files, lexical scope, computed keys", () => {
  it("RED: a spec, fixture or story file in the folder is not read (the border gate's test-file rule)", async () => {
    const helper = `const PERSIST = new Set(["alpha_beta_save"]);\nexport const isPersist = (tool: string) => PERSIST.has(tool);\n`;
    const r = await check({
      files: { [`${DIR}/y.spec.ts`]: helper, [`${DIR}/z.fixture.ts`]: helper, [`${DIR}/w.stories.ts`]: helper },
    });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.filesRead).toBe(1);
  });

  it("RED: a set or table is the declaration in its own scope; a same-named one in a sibling function is not read", async () => {
    const extra =
      `export function a(tool: string) { const TOOLS = new Set(["alpha_beta_one"]); return TOOLS.has(tool); }\n` +
      `export function b(tool: string) { const TOOLS = new Set(["alpha_beta_two"]); return TOOLS.size; }\n` +
      `export function c(tool: string) { const MAP: Record<string, number> = { alpha_beta_three: 1 }; MAP["alpha_beta_six"] = 3; return MAP[tool]; }\n` +
      `export function d() { const MAP: Record<string, number> = { alpha_beta_four: 1 }; MAP.alpha_beta_five = 2; return MAP; }\n` +
      `const SHADOWED = new Set(["alpha_beta_seven"]);\n` +
      `export function e(SHADOWED: Set<string>, tool: string) { return SHADOWED.has(tool); }\n` +
      `export function g(tool: string) { const NAME = "alpha_beta_nine"; { const NAME = "objects_save"; const S = new Set([NAME]); return S.has(tool); } }\n`;
    const code = route() + extra;
    const r = await check({ code });
    for (const n of ["alpha_beta_one", "alpha_beta_three", "alpha_beta_six"]) expect(text(r)).toContain(`:: ${n}`);
    for (const n of ["alpha_beta_two", "alpha_beta_four", "alpha_beta_five", "alpha_beta_seven", "alpha_beta_nine"]) {
      expect(text(r)).not.toContain(`:: ${n}`);
    }
  });

  it("RED: a const member resolves in its own scope, not to a same-named const elsewhere", async () => {
    const extra =
      `export function h(tool: string) { const SEND = "alpha_beta_send"; const S = new Set([SEND]); return S.has(tool); }\n` +
      `export function i() { const SEND = "objects_save"; return SEND; }\n`;
    const r = await check({ code: route() + extra });
    expect(text(r)).toContain(`+ ${ROUTE} :: admission set :: alpha_beta_send`);
  });

  it("RED: a computed key of a string or a template without expressions in the shaper table is an item", async () => {
    const shapers = `  ["alpha_beta_send"](raw) { return raw; },\n  [\`alpha_beta_parse\`]: (raw) => raw,\n  "alpha_beta_plan": (raw) => raw,\n`;
    const r = await check({ code: route({ shapers }) });
    expect(r.ok).toBe(false);
    for (const n of ["alpha_beta_send", "alpha_beta_parse", "alpha_beta_plan"]) {
      expect(text(r)).toContain(`+ ${ROUTE} :: input shaper table :: ${n}`);
    }
  });
});

describe("the recorded list", () => {
  it("passes a listed name that stands exactly as often as its entry", async () => {
    const code = route({ admit: ["alpha_beta_send"], extra: `  if (tool === "alpha_beta_send") return {};\n` });
    const r = await check({ code, entries: [entry("admission set", "alpha_beta_send"), entry("tool comparison", "alpha_beta_send")] });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.recorded).toBe(2);
  });

  it("RED: a listed name that stands more often fails as widened; less often until its count is lowered; gone until removed", async () => {
    const twice = route({ extra: `  if (tool === "alpha_beta_send") return {};\n  if (tool === "alpha_beta_send") return {};\n` });
    const widened = await check({ code: twice, entries: [entry("tool comparison", "alpha_beta_send")] });
    expect(widened.ok).toBe(false);
    expect(text(widened)).toContain("tool comparison :: alpha_beta_send (count 1 -> 2");
    const narrowed = await check({ code: twice, entries: [entry("tool comparison", "alpha_beta_send", 3)] });
    expect(narrowed.ok).toBe(false);
    expect(text(narrowed)).toContain("lower its count");
    const gone = await check({ entries: [entry("tool comparison", "alpha_beta_send")] });
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`- ${ROUTE} :: tool comparison :: alpha_beta_send`);
  });

  it("a recorded name stays an item while it stands, also when its package leaves the locks", async () => {
    const code = route({ admit: ["alpha_beta_send"] });
    const r = await check({ code, packs: ["@example-org/gamma-delta-agent"], entries: [entry("admission set", "alpha_beta_send")] });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(1);
  });

  it("RED: an entry without its issue, with an unknown position, or recorded twice is refused", async () => {
    const { dataProblems } = await load();
    expect(dataProblems({ entries: [{ ...entry("tool comparison", "x"), issue: undefined }] }).join()).toContain("needs its issue");
    expect(dataProblems({ entries: [entry("somewhere", "x")] }).join()).toContain("needs a file, a name and a position");
    expect(dataProblems({ entries: [entry("tool comparison", "x"), entry("tool comparison", "x")] }).join()).toContain("recorded twice");
    expect(dataProblems({})).toEqual(["the list has no `entries` array"]);
  });

  it("recordedGrowth names a new entry and a raised count; a shrink is no growth", async () => {
    const { recordedGrowth } = await load();
    const a = entry("tool comparison", "x");
    expect(recordedGrowth({ entries: [a] }, { entries: [] })).toEqual([]);
    expect(recordedGrowth({ entries: [{ ...a, count: 2 }] }, { entries: [a] })).toEqual([]);
    expect(recordedGrowth({ entries: [a] }, { entries: [{ ...a, count: 2 }] })).toEqual([`${ROUTE} :: tool comparison :: x (count 1 -> 2)`]);
    expect(recordedGrowth({ entries: [] }, { entries: [a] })).toEqual([`${ROUTE} :: tool comparison :: x (new)`]);
  });
});

describe("fails closed", () => {
  it("RED: without the route, without an admission set or a shaper table, or without a lock", async () => {
    const noRoute = await check({ code: null });
    expect(noRoute.ok).toBe(false);
    expect(text(noRoute)).toContain("route.ts is not there");
    const noSet = await check({ code: route().replace("ALLOWED_TOOLS.has(tool)", "true") });
    expect(text(noSet)).toContain("no admission set was read");
    const noTable = await check({ code: route().replace("TOOL_INPUT_SHAPERS[tool]", "TOOL_INPUT_SHAPERS.objects_save") });
    expect(text(noTable)).toContain("no input shaper table was read");
    const g = await load();
    const files = baseFiles();
    delete files["cinatra-dev-extensions.lock.json"];
    const noLock = g.runCheck({ repoRoot: tree(files), env: envWithoutBase() });
    expect(noLock.ok).toBe(false);
    expect(text(noLock)).toContain("cannot read the pack universe");
  });

  it("RED: without the recorded list, or with one that does not parse", async () => {
    const g = await load();
    const missing = g.runCheck({ repoRoot: tree({ ...baseFiles(), [RECORDED]: null }), env: envWithoutBase() });
    expect(text(missing)).toContain("must exist");
    const broken = g.runCheck({ repoRoot: tree({ ...baseFiles(), [RECORDED]: "{" }), env: envWithoutBase() });
    expect(text(broken)).toContain("does not parse");
  });
});

describe("against the base branch", () => {
  const run = async (base, head) => {
    const f = makeFloorRepo({ base, head });
    fixtures.push(f);
    const g = await load();
    return g.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  };

  it("RED: an entry added in the change fails even when the code holds it", async () => {
    const code = route({ admit: ["alpha_beta_send"] });
    const r = await run({ ...baseFiles(), [GATE]: "// the check\n" }, { [ROUTE]: code, [RECORDED]: { note: "made up", entries: [entry("admission set", "alpha_beta_send")] } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`${ROUTE} :: admission set :: alpha_beta_send (new)`);
  });

  it("the change that introduces the check (neither the check nor its list on the base) may record what stands", async () => {
    const code = route({ admit: ["alpha_beta_send"] });
    const base = baseFiles({ code });
    delete base[RECORDED];
    const r = await run(base, { [RECORDED]: { note: "made up", entries: [entry("admission set", "alpha_beta_send")] } });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("the change that introduces the check");
  });

  it("a shrink against the base passes", async () => {
    const code = route({ admit: ["alpha_beta_send"] });
    const r = await run(
      { ...baseFiles({ code, entries: [entry("admission set", "alpha_beta_send")] }), [GATE]: "// the check\n" },
      { [ROUTE]: route(), [RECORDED]: { note: "made up", entries: [] } },
    );
    expect(r.ok, text(r)).toBe(true);
  });
});

describe("the real tree", () => {
  it(
    "passes over core as committed with its recorded list (and, on a pull request's run, holds the list against the base)",
    async () => {
      const g = await load();
      const r = g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env });
      expect(r.ok, text(r)).toBe(true);
      expect(r.counts.filesRead).toBeGreaterThan(1);
      expect(r.counts.sets).toBeGreaterThan(0);
      expect(r.counts.tables).toBeGreaterThan(0);
      expect(r.counts.recorded).toBe(r.counts.items);
    },
    120_000,
  );
});

describe("what the same file writes into a set or a table after or beside its literal (cinatra#5056)", () => {
  /** The new names the check reports at one position, sorted. */
  const found = (r, position) =>
    r.lines
      .map((l) => l.match(/^\s+\+ \S+ :: (.+?) :: (\S+) \(/))
      .filter((m) => m && m[1] === position)
      .map((m) => m[2])
      .sort();
  const names = (...suffixes) => suffixes.map((s) => `alpha_beta_${s}`).sort();
  /** The made-up route with the given members written into its admission set's literal. */
  const withMembers = (members, code = route()) => code.replace(`"objects_save",\n`, `"objects_save",\n  ${members},\n`);
  const expectNames = async (code, position, ...suffixes) => {
    const r = await check({ code });
    expect(found(r, position), text(r)).toEqual(names(...suffixes));
  };

  it("RED: add, a chain of adds, an add of a same-file const and an add on the declaration", async () => {
    const code =
      `const SEND = "alpha_beta_const";\n` +
      route().replace(`]);\nconst TOOL`, `]).add("alpha_beta_declared");\nconst TOOL`) +
      `ALLOWED_TOOLS.add("alpha_beta_one");\nALLOWED_TOOLS.add("alpha_beta_two").add("alpha_beta_three");\nALLOWED_TOOLS.add(SEND);\n`;
    await expectNames(code, "admission set", "const", "declared", "one", "two", "three");
  });

  it("RED: a spread into the set of a literal list, of a same-file list and of a same-file set", async () => {
    const code =
      `const MORE = ["alpha_beta_list"];\nconst BASE = new Set(["alpha_beta_set"]);\n` +
      withMembers(`...["alpha_beta_inline"], ...MORE, ...BASE`);
    await expectNames(code, "admission set", "inline", "list", "set");
  });

  it("RED: concat into the set, and a set built from a same-file list", async () => {
    const code =
      `const MORE = ["alpha_beta_list"];\nconst ALL = ["objects_save"].concat(["alpha_beta_one"], "alpha_beta_two", MORE);\n` +
      route().replace(/new Set\(\[[^\]]*\]\)/, "new Set(ALL)");
    await expectNames(code, "admission set", "list", "one", "two");
  });

  it("RED: the set assigned again, with a plain or a logical assignment", async () => {
    const code =
      route().replace("const ALLOWED_TOOLS", "let ALLOWED_TOOLS") +
      `ALLOWED_TOOLS = new Set([...ALLOWED_TOOLS, "alpha_beta_again"]);\n` +
      `ALLOWED_TOOLS ||= new Set(["alpha_beta_or"]);\nALLOWED_TOOLS ??= new Set(["alpha_beta_nullish"]);\n` +
      `ALLOWED_TOOLS &&= new Set(["alpha_beta_and"]);\n`;
    await expectNames(code, "admission set", "again", "and", "nullish", "or");
  });

  it("RED: the keys of a matched Map, those of its entries and those set later", async () => {
    const code =
      route() +
      `const KNOWN = new Map([["alpha_beta_entry", 1]]);\nKNOWN.set("alpha_beta_later", 2);\n` +
      `export const known = (tool: string) => KNOWN.has(tool);\n`;
    await expectNames(code, "admission set", "entry", "later");
  });

  it("RED: every assignment operator on a property or an element of the table", async () => {
    const operators = ["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="];
    const code =
      route() +
      operators
        .map((op, i) => `TOOL_INPUT_SHAPERS.alpha_beta_p${i} ${op} shape;\nTOOL_INPUT_SHAPERS["alpha_beta_e${i}"] ${op} shape;\n`)
        .join("");
    await expectNames(code, "input shaper table", ...operators.flatMap((_, i) => [`p${i}`, `e${i}`]));
  });

  it("RED: Object.assign of literal objects into the table, and as its declaration", async () => {
    const code =
      route() +
      `Object.assign(TOOL_INPUT_SHAPERS, { alpha_beta_one: shape }, { "alpha_beta_two": shape });\n` +
      `const MORE = { alpha_beta_three: shape };\nObject.assign(TOOL_INPUT_SHAPERS, MORE);\n` +
      `const BUILT = Object.assign({}, { alpha_beta_built: shape });\nexport const built = (tool: string) => BUILT[tool];\n`;
    await expectNames(code, "input shaper table", "built", "one", "three", "two");
  });

  it("RED: a spread into the table, and the table assigned again", async () => {
    const code =
      `const MORE = { alpha_beta_more: shape };\n` +
      route({ shapers: `  ...MORE,\n  ...{ alpha_beta_inline: shape },\n` }).replace("const TOOL_INPUT_SHAPERS", "let TOOL_INPUT_SHAPERS") +
      `TOOL_INPUT_SHAPERS = { ...TOOL_INPUT_SHAPERS, alpha_beta_again: shape };\n`;
    await expectNames(code, "input shaper table", "again", "inline", "more");
  });

  it("RED: a name written once that reaches two sets is counted once", async () => {
    const code =
      `const MORE = ["alpha_beta_send"];\n` +
      withMembers("...MORE") +
      `const SECOND = new Set(["objects_save", ...MORE]);\nexport const second = (tool: string) => SECOND.has(tool);\n`;
    const r = await check({ code, entries: [entry("admission set", "alpha_beta_send")] });
    expect(r.ok, text(r)).toBe(true);
  });

  it("RED: a Map built from a concat of same-file entries", async () => {
    const code =
      route() +
      `const ENTRIES: [string, number][] = [["alpha_beta_held", 1]];\n` +
      `const KNOWN = new Map(ENTRIES.concat([["alpha_beta_joined", 2]]));\n` +
      `export const known = (tool: string) => KNOWN.has(tool);\n`;
    await expectNames(code, "admission set", "held", "joined");
  });

  it("RED: what is added to a same-file set, list or Map before it is spread or copied into the matched one", async () => {
    const code =
      `const MORE = new Set<string>();\nMORE.add("alpha_beta_added");\n` +
      `const LIST: string[] = [];\nLIST.push("alpha_beta_pushed", ...["alpha_beta_spread"]);\nLIST.unshift("alpha_beta_first");\nLIST[9] = "alpha_beta_indexed";\n` +
      withMembers("...MORE, ...LIST") +
      `const SOURCE = new Map<string, number>();\nSOURCE.set("alpha_beta_key", 1);\nconst PAIRS: [string, number][] = [];\nPAIRS.push(["alpha_beta_pair", 1]);\n` +
      `const COPY = new Map([...SOURCE, ...PAIRS]);\nexport const known = (tool: string) => COPY.has(tool);\n`;
    await expectNames(code, "admission set", "added", "first", "indexed", "key", "pair", "pushed", "spread");
  });

  it("RED: what is written into a same-file object before it is put into the table", async () => {
    const code =
      `const NAMED = "alpha_beta_const";\nconst SPREAD: Record<string, unknown> = {};\nSPREAD.alpha_beta_property = shape;\nSPREAD["alpha_beta_element"] = shape;\nSPREAD[NAMED] = shape;\n` +
      route({ shapers: `  ...SPREAD,\n` }) +
      `const EXTRA: Record<string, unknown> = {};\nObject.assign(EXTRA, { alpha_beta_assigned: shape });\nObject.assign(TOOL_INPUT_SHAPERS, EXTRA);\n`;
    await expectNames(code, "input shaper table", "assigned", "const", "element", "property");
  });

  it("RED: a circle of names ends, and each written name is still read", async () => {
    const code =
      `let FIRST: string[] = ["alpha_beta_start"];\nlet SECOND = [...FIRST];\nFIRST = SECOND.concat("alpha_beta_round");\nSECOND = FIRST;\n` +
      withMembers("...SECOND");
    await expectNames(code, "admission set", "round", "start");
  });

  it("an object that the file only writes by the tool name is no shaper table", async () => {
    const code =
      route() +
      `const counts: Record<string, number> = {};\nObject.assign(counts, { alpha_beta_send: 0 });\n` +
      `export function count(tool: string) {\n  counts[tool] = 1;\n  counts[tool] += 1;\n  counts[tool]++;\n  --counts[tool];\n  delete counts[tool];\n}\n`;
    const r = await check({ code });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(0);
  });

  it("a write after a set, a Map or a table has copied its source does not count for that copy", async () => {
    const code =
      `const LIST = ["objects_save"];\nconst PAIRS: [string, number][] = [];\nconst BASE: Record<string, unknown> = {};\n` +
      withMembers("...LIST") +
      `const SECOND = new Set(LIST);\nexport const second = (tool: string) => SECOND.has(tool);\n` +
      `const KNOWN = new Map(PAIRS.concat([]));\nexport const known = (tool: string) => KNOWN.has(tool);\n` +
      `const BUILT = Object.assign({}, BASE);\nexport const built = (tool: string) => BUILT[tool];\n` +
      `LIST.push("alpha_beta_send");\nPAIRS.push(["alpha_beta_pair", 1]);\nBASE.alpha_beta_key = shape;\n`;
    const r = await check({ code });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(0);
  });

  it("RED: a write before the copy, an alias, and a copy made inside a function still count", async () => {
    const code =
      route() +
      `const LIST: string[] = [];\nLIST.push("alpha_beta_before");\nconst COPY = new Set(LIST);\nexport const copy = (tool: string) => COPY.has(tool);\n` +
      `const SOURCE: string[] = [];\nconst ALIAS = SOURCE;\nSOURCE.push("alpha_beta_alias");\nexport const alias = (tool: string) => new Set(ALIAS).size && ALIAS.has(tool);\n` +
      `const LATE: string[] = [];\nexport function late(tool: string) {\n  const built = new Set(LATE);\n  return built.has(tool);\n}\nLATE.push("alpha_beta_late");\n`;
    await expectNames(code, "admission set", "alias", "before", "late");
  });

  it("an update whose result is thrown away is no read, however it is thrown away", async () => {
    const code =
      route() +
      `const counts: Record<string, number> = { alpha_beta_send: 0 };\n` +
      `export function count(tool: string, on: boolean) {\n  void counts[tool]++;\n  void (counts[tool] += 1);\n  (counts[tool]++);\n` +
      `  counts[tool]++, on;\n  on && counts[tool]++;\n  on ? counts[tool]-- : ++counts[tool];\n  for (counts[tool] += 1; on; counts[tool]++) break;\n}\n`;
    const r = await check({ code });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(0);
  });

  it("RED: a table whose value by the tool name is used is read, also through an assignment that hands it on", async () => {
    const code =
      route() +
      `const LAZY: Record<string, unknown> = { alpha_beta_lazy: shape };\nexport const lazy = (tool: string) => (LAZY[tool] ??= shape);\n` +
      `const SEEN: Record<string, number> = { alpha_beta_seen: 0 };\nexport const next = (tool: string) => SEEN[tool]++;\n`;
    await expectNames(code, "input shaper table", "lazy", "seen");
  });

  it("ordinary code stays green: a name held elsewhere, an imported list, a set or table that is not matched", async () => {
    const code =
      `import { MORE, EXTRA } from "./lists";\n` +
      withMembers("...MORE") +
      `ALLOWED_TOOLS.add("alpha_send");\n` +
      `export function extend(name: string, others: string[], table: Record<string, number>) {\n` +
      `  ALLOWED_TOOLS.add(name);\n  for (const other of others) ALLOWED_TOOLS.add(other);\n` +
      `  Object.assign(TOOL_INPUT_SHAPERS, EXTRA, table);\n  return new Set(["objects_save"].concat(others, MORE));\n}\n` +
      `const SEEN = new Set<string>();\nSEEN.add("alpha_beta_seen");\n` +
      `const LABELS: Record<string, string> = {};\nLABELS.alpha_beta_label ??= "x";\nObject.assign(LABELS, { alpha_beta_other: "y" });\n` +
      `export const copy = Object.assign({}, TOOL_INPUT_SHAPERS, { alpha_beta_copy: 1 });\n` +
      `export function own(ALLOWED_TOOLS: Set<string>) { ALLOWED_TOOLS.add("alpha_beta_param"); }\n`;
    const r = await check({ code });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.items).toBe(0);
  });
});
