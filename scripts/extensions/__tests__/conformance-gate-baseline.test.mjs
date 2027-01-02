// Core's own run of the shared extension check enforces (cinatra#3828).
//
// The check's module is imported inside each test, so a checkout without the
// new exports fails each case by an assertion. Fixture packages and lists are
// made up and live under a temporary directory. No test reads the CI
// environment or the real base: the comparison with the base runs in CI in
// the "Border floors — base guard" step of gates.yml.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { dropContentAtBase, makeFloorRepo } from "../../audit/__tests__/floor-base-fixture.mjs";
import { compilableFlow } from "./compilable-flow.mjs";

// A README that meets the README contract (rule readme.section-contract, cinatra#3828).
const FIXTURE_README =
  "# Fixture\n\nA made-up extension package for the tests of the shared conformance check. It reads nothing outside its own folder and does nothing when it runs.\n\n## Works with\n\n- The shared conformance check\n\n## Capabilities\n\n- Stands in for a real extension package\n- Carries only the files a test gives it\n";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "extension-conformance-gate.yml");
const GATES = join(REPO_ROOT, ".github", "workflows", "gates.yml");
const LIST_REL = "scripts/audit/extension-conformance-known-findings.json";
const SCRIPT_REL = "scripts/extensions/conformance-gate.mjs";
const LIST = join(REPO_ROOT, ...LIST_REL.split("/"));
const TIMEOUT = 60_000;

async function gate() {
  try {
    return await import("../conformance-gate.mjs");
  } catch (err) {
    expect.fail(`the conformance check module does not load: ${err?.message ?? err}`);
  }
}

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const AGENT = "@example-org/sample-agent";
/** The fields that each agent has in its manifest. */
const AGENT_FIELDS = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "made-up", sourceVersionId: "made-up-1", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null };
const HOST_RUN_KEY = "roles.host-run-code-declared-in-agent::package.json";
const MIGRATIONS_DIR_KEY = "roles.migrations-dir-declared-in-agent::package.json";
// cinatra#5424: each crossing of the agent rule has a key of its own, `rule::file::item`.
const toolKey = (name) => `${HOST_RUN_KEY}::cinatra.tools[${JSON.stringify(name)}]`;
const rendererKey = (id) => `${HOST_RUN_KEY}::cinatra.fieldRenderers[${JSON.stringify(id)}]`;
const SERVER_ENTRY_KEY = `${HOST_RUN_KEY}::cinatra.serverEntry`;
const VIEWS_KEY = `${HOST_RUN_KEY}::cinatra.views`;
const LOOKUP_KEY = toolKey("lookup");

/** A made-up agent package; with `tool`, its manifest declares a tool module (one blocking finding); with `migrationsDir`, a migrations directory. */
function agentPackage({ tool, migrationsDir }) {
  const root = mkdtempSync(join(tmpdir(), "conformance-baseline-"));
  temps.push(root);
  const cinatra = { ...AGENT_FIELDS, kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [] };
  if (tool) cinatra.tools = [{ name: "lookup", module: "./cinatra/tools/lookup.json" }];
  if (migrationsDir !== undefined) cinatra.migrationsDir = migrationsDir;
  const files = {
    "package.json": JSON.stringify({ name: AGENT, version: "0.0.1", license: "Apache-2.0", files: ["cinatra"], cinatra }),
    "README.md": FIXTURE_README,
    "cinatra/oas.json": JSON.stringify(compilableFlow()),
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

/** A made-up agent package whose `cinatra` block carries `extra` and which ships `shipped` (cinatra#5424). */
function agentWith(extra, shipped = {}) {
  const root = mkdtempSync(join(tmpdir(), "conformance-baseline-"));
  temps.push(root);
  const cinatra = { ...AGENT_FIELDS, kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [], ...extra };
  const files = {
    "package.json": JSON.stringify({ name: AGENT, version: "0.0.1", license: "Apache-2.0", files: ["cinatra", "src"], cinatra }),
    "README.md": FIXTURE_README,
    "cinatra/oas.json": JSON.stringify(compilableFlow()),
    ...shipped,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const TOOL = (name) => ({ name, module: `./cinatra/tools/${name}.mjs` });
const RENDERER = (id) => ({ id, kind: "made-up", component: { entry: `./src/renderers/${id.split(":").pop()}`, propsApiVersion: 1 } });
const VIEWS = { abiVersion: 1, entries: [{ viewType: "made_up", entry: "./src/views/made-up", propsApiVersion: 1 }] };

describe("one key per crossing of the agent rule (cinatra#5424)", () => {
  async function run(extra, recorded, shipped) {
    const m = await gate();
    expect(m.findingKey, "the check exports findingKey").toBeTypeOf("function");
    const result = m.runConformanceGate({ packageDir: agentWith(extra, shipped), sdkRoot: REPO_ROOT, baseline: { [AGENT]: Object.fromEntries(recorded.map((k) => [k, "example#1"])) } });
    // Only this rule's findings and the list's own: the made-up views entry resolves to no file,
    // which another rule of the check reports.
    const ours = (f) => f.rule === "roles.host-run-code-declared-in-agent" || f.rule.startsWith("baseline.");
    return { result, blocking: result.blocking.filter(ours).map(m.findingKey).sort(), known: result.known.filter(ours).map(m.findingKey).sort() };
  }

  it("an agent recorded for tool A that also declares tool B fails for B; A stays known", async () => {
    const r = await run({ tools: [TOOL("alpha"), TOOL("beta")] }, [toolKey("alpha")]);
    expect(r.result.conform).toBe(false);
    expect(r.blocking).toEqual([toolKey("beta")]);
    expect(r.known).toEqual([toolKey("alpha")]);
  });

  it("an agent recorded for a tool that also declares a server entry fails for the server entry", async () => {
    const r = await run({ tools: [TOOL("alpha")], serverEntry: "./src/register.ts" }, [toolKey("alpha")]);
    expect(r.result.conform).toBe(false);
    expect(r.blocking).toEqual([SERVER_ENTRY_KEY]);
    expect(r.known).toEqual([toolKey("alpha")]);
  });

  it("an agent recorded for renderer X that also declares renderer Y, or views, fails for each of them", async () => {
    const r = await run({ fieldRenderers: [RENDERER("made-up:x"), RENDERER("made-up:y")], views: VIEWS }, [rendererKey("made-up:x")]);
    expect(r.blocking).toEqual([rendererKey("made-up:y"), VIEWS_KEY].sort());
    expect(r.known).toEqual([rendererKey("made-up:x")]);
  });

  it("controls: each form recorded under its own key is known and the package conforms", async () => {
    const keys = [toolKey("alpha"), toolKey("beta"), SERVER_ENTRY_KEY, rendererKey("made-up:x"), VIEWS_KEY];
    // The package ships every file its manifest names, so this rule's crossings are its only findings.
    const shipped = {
      "cinatra/tools/alpha.mjs": "export default () => 1;\n",
      "cinatra/tools/beta.mjs": "export default () => 1;\n",
      "src/register.ts": "export default function register() {}\n",
      "src/renderers/x.ts": "export default {};\n",
      "src/views/made-up.ts": "export default {};\n",
    };
    // Each of these files is a crossing of the program file rule too (cinatra#3828), under a key of its own.
    const files = Object.keys(shipped).map((rel) => `roles.program-file-in-agent::${rel}`);
    const r = await run({ tools: [TOOL("alpha"), TOOL("beta")], serverEntry: "./src/register.ts", fieldRenderers: [RENDERER("made-up:x")], views: VIEWS }, [...keys, ...files], shipped);
    expect(r.blocking).toEqual([]);
    expect(r.known).toEqual([...keys].sort());
    expect(r.result.blocking).toEqual([]);
    expect(r.result.conform).toBe(true);
  });

  it("removing tool A leaves B's entry valid: the list without A's entry holds, nothing is stale and nothing is new", async () => {
    const m = await gate();
    expect(m.baselineGrowth, "the check exports baselineGrowth").toBeTypeOf("function");
    const r = await run({ tools: [TOOL("beta")] }, [toolKey("beta")]);
    expect(r.blocking).toEqual([]);
    expect(r.known).toEqual([toolKey("beta")]);
    const before = { [AGENT]: { [toolKey("alpha")]: "example#1", [toolKey("beta")]: "example#1" } };
    expect(m.baselineGrowth(before, { [AGENT]: { [toolKey("beta")]: "example#1" } })).toEqual([]);
    // the entry of the removed tool is reported stale, under the file package.json
    const stale = await run({ tools: [TOOL("beta")] }, [toolKey("alpha"), toolKey("beta")]);
    expect(stale.result.blocking.map((f) => [f.rule, f.file])).toEqual([["baseline.recorded-finding-gone", "package.json"]]);
  });

  it("the list against the base admits no new key by itself, an itemized key under a shared base key included", async () => {
    const m = await gate();
    expect(m.baselineGrowth, "the check exports baselineGrowth").toBeTypeOf("function");
    const base = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
    expect(m.baselineGrowth(base, { [AGENT]: { [toolKey("alpha")]: "example#1", [SERVER_ENTRY_KEY]: "example#1" } })).toEqual([
      `${AGENT}: ${SERVER_ENTRY_KEY} (the base does not hold it)`,
      `${AGENT}: ${toolKey("alpha")} (the base does not hold it)`,
    ]);
  });

  // The split of the shared key is admitted only where it is PROVEN at the base: the pinned
  // manifests are the same (the lock files did not change), the base's own reading reports the
  // same number of crossings of that rule and file under the shared key, and the head's reading
  // reports exactly that item.
  const manifest = (extra) => ({ name: AGENT, cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [], ...extra } });
  const baseReadOf = (rules) => (pkg) => rules.checkAgentKindRoles(pkg).map(({ rule, file, detail }) => ({ rule, file, detail }));

  it("the reviewer's case: a recorded tool stays, a server entry is added and both item keys are recorded: growth", async () => {
    const m = await gate();
    expect(m.provenSplitKeys, "the check exports provenSplitKeys").toBeTypeOf("function");
    const rules = await import("../lib/conformance-rules.mjs");
    const base = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
    const head = { [AGENT]: { [toolKey("alpha")]: "example#1", [SERVER_ENTRY_KEY]: "example#1" } };
    // the server entry came with a new pin of the package: the lock files changed
    const withServer = manifest({ tools: [TOOL("alpha")], serverEntry: "./src/register.ts" });
    const read = { manifestOf: () => withServer, baseRead: baseReadOf(rules), headRead: rules.checkAgentKindRoles };
    expect(m.provenSplitKeys({ base, head, locksEqual: false, ...read })).toEqual([]);
    // the same pin: the manifest has no server entry, so only the tool's key is proven
    const toolOnly = manifest({ tools: [TOOL("alpha")] });
    const same = m.provenSplitKeys({ base, head, locksEqual: true, manifestOf: () => toolOnly, baseRead: baseReadOf(rules), headRead: rules.checkAgentKindRoles });
    expect(same).toEqual([{ pkg: AGENT, key: toolKey("alpha") }]);
    // a reading the base did not have (the head reads one more crossing than the base): nothing is proven
    const newReading = m.provenSplitKeys({ base, head, locksEqual: true, manifestOf: () => withServer, baseRead: (pkg) => baseReadOf(rules)(pkg).slice(0, 1), headRead: rules.checkAgentKindRoles });
    expect(newReading).toEqual([]);
  });

  it("the reviewer's equal-count substitution: the base reads the tool, the head reads only the server entry: nothing is admitted", async () => {
    const m = await gate();
    expect(m.baseCrossingOf, "the check exports baseCrossingOf").toBeTypeOf("function");
    const rules = await import("../lib/conformance-rules.mjs");
    const both = manifest({ tools: [TOOL("alpha")], serverEntry: "./src/register.ts" });
    const base = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
    const head = { [AGENT]: { [SERVER_ENTRY_KEY]: "example#1" } };
    const baseRead = (pkg) => baseReadOf(rules)(pkg).filter((f) => f.detail.includes("declares the tool"));
    const headRead = (pkg) => rules.checkAgentKindRoles(pkg).filter((f) => f.item === "cinatra.serverEntry");
    expect(baseRead(both)).toHaveLength(1);
    expect(headRead(both)).toHaveLength(1);
    expect(m.provenSplitKeys({ base, head, locksEqual: true, manifestOf: () => both, baseRead, headRead })).toEqual([]);
    // a removal together with an addition admits nothing either
    const headBoth = { [AGENT]: { [toolKey("alpha")]: "example#1", [SERVER_ENTRY_KEY]: "example#1" } };
    expect(m.provenSplitKeys({ base, head: headBoth, locksEqual: true, manifestOf: () => both, baseRead, headRead: rules.checkAgentKindRoles })).toEqual([]);
  });

  it("a base finding maps to its crossing one to one, for each of the four forms; a form without an identity maps to none", async () => {
    const m = await gate();
    expect(m.baseCrossingOf, "the check exports baseCrossingOf").toBeTypeOf("function");
    const rules = await import("../lib/conformance-rules.mjs");
    const all = manifest({
      tools: [TOOL("alpha"), TOOL('we"ird')],
      serverEntry: "./src/register.ts",
      fieldRenderers: [RENDERER("made-up:x"), RENDERER("made-up:y")],
      views: VIEWS,
    });
    const head = rules.checkAgentKindRoles(all);
    const items = head.map((f) => f.item);
    expect(items).toEqual([
      'cinatra.tools["alpha"]',
      'cinatra.tools["we\\"ird"]',
      "cinatra.serverEntry",
      'cinatra.fieldRenderers["made-up:x"]',
      'cinatra.fieldRenderers["made-up:y"]',
      "cinatra.views",
    ]);
    // the base reader's finding (rule, file, detail; no item) maps to the head's item
    expect(baseReadOf(rules)(all).map(m.baseCrossingOf)).toEqual(items);
    expect(new Set(items).size).toBe(items.length);
    // an entry without a name or id, and a value that is not an array, carry no identity
    const odd = manifest({ tools: ["not-an-object"], fieldRenderers: { x: {} } });
    expect(baseReadOf(rules)(odd).map(m.baseCrossingOf)).toEqual([null, null]);
    expect(m.baseCrossingOf({ rule: "roles.host-run-code-declared-in-agent", file: "package.json", detail: "some other wording" })).toBe(null);
  });

  it("a split proven at the base is admitted, crossing by crossing; another package, an unknown manifest or a base without the shared key prove nothing", async () => {
    const m = await gate();
    expect(m.provenSplitKeys, "the check exports provenSplitKeys").toBeTypeOf("function");
    const rules = await import("../lib/conformance-rules.mjs");
    const both = manifest({ tools: [TOOL("alpha"), TOOL("beta")] });
    const base = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
    const head = { [AGENT]: { [toolKey("alpha")]: "example#1", [toolKey("beta")]: "example#1" } };
    const read = { manifestOf: () => both, baseRead: baseReadOf(rules), headRead: rules.checkAgentKindRoles };
    expect(m.provenSplitKeys({ base, head, locksEqual: true, ...read })).toEqual([
      { pkg: AGENT, key: toolKey("alpha") },
      { pkg: AGENT, key: toolKey("beta") },
    ]);
    expect(m.provenSplitKeys({ base, head: { "@example-org/other-agent": head[AGENT] }, locksEqual: true, ...read })).toEqual([]);
    expect(m.provenSplitKeys({ base, head, locksEqual: true, ...read, manifestOf: () => null })).toEqual([]);
    expect(m.provenSplitKeys({ base: { [AGENT]: { [toolKey("alpha")]: "example#1" } }, head, locksEqual: true, ...read })).toEqual([]);
  });
});

// cinatra#5424, stage 2: the setup page exports rule and the UI imports rule, one key per crossing.
const EXPORT_RULE = "roles.setup-page-export-outside-connector";
const UI_RULE = "roles.ui-import-in-agent-skill-or-workflow";
const exportKey = (sub) => `${EXPORT_RULE}::package.json::exports[${JSON.stringify(sub)}]`;
const uiKey = (file, spec) => `${UI_RULE}::${file}::imports[${JSON.stringify(spec)}]`;
const VIEW_FILE = "src/view.tsx";
const TWO_UI = 'import React from "react";\nimport { createRoot } from "react-dom/client";\nexport const V = () => <div />;\nexport const r = createRoot;\n';

/** A made-up skill package: its `exports`, and the files it ships. */
function skillWith({ exports, shipped = {} }) {
  const root = mkdtempSync(join(tmpdir(), "conformance-baseline-"));
  temps.push(root);
  const files = {
    "package.json": JSON.stringify({ name: AGENT, version: "0.0.1", license: "Apache-2.0", files: ["src", "skills"], ...(exports ? { exports } : {}), cinatra: { kind: "skill", apiVersion: "cinatra.ai/v1", dependencies: [] } }),
    "README.md": FIXTURE_README,
    "skills/sample/SKILL.md": "# Sample\n",
    ...shipped,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

describe("one key per crossing of the setup page exports rule and the UI imports rule (cinatra#5424)", () => {
  const BOTH_EXPORTS = { "./setup-page": "./src/setup-page.js", "./settings-page": "./src/settings-page.js" };
  async function run(opts, recorded) {
    const m = await gate();
    expect(m.findingKey, "the check exports findingKey").toBeTypeOf("function");
    const result = m.runConformanceGate({ packageDir: skillWith(opts), sdkRoot: REPO_ROOT, baseline: { [AGENT]: Object.fromEntries(recorded.map((k) => [k, "example#1"])) } });
    const ours = (f) => f.rule === EXPORT_RULE || f.rule === UI_RULE || f.rule.startsWith("baseline.");
    return { result, blocking: result.blocking.filter(ours).map(m.findingKey).sort(), known: result.known.filter(ours).map(m.findingKey).sort() };
  }

  it("a package recorded for one setup page export that declares the other fails for the other", async () => {
    const r = await run({ exports: BOTH_EXPORTS }, [exportKey("./setup-page")]);
    expect(r.blocking).toEqual([exportKey("./settings-page")]);
    expect(r.known).toEqual([exportKey("./setup-page")]);
  });

  it("a package recorded for one UI package in a file that imports a second one fails for the second", async () => {
    const r = await run({ shipped: { [VIEW_FILE]: TWO_UI } }, [uiKey(VIEW_FILE, "react")]);
    expect(r.blocking).toEqual([uiKey(VIEW_FILE, "react-dom/client")]);
    expect(r.known).toEqual([uiKey(VIEW_FILE, "react")]);
  });

  it("control: each crossing recorded under its own key is known and the package conforms", async () => {
    const keys = [exportKey("./setup-page"), exportKey("./settings-page"), uiKey(VIEW_FILE, "react"), uiKey(VIEW_FILE, "react-dom/client")];
    const shipped = { [VIEW_FILE]: TWO_UI, "src/setup-page.js": "export default {};\n", "src/settings-page.js": "export default {};\n" };
    // the skill's `.tsx` file is a crossing of its own rule, recorded beside them
    const r = await run({ exports: BOTH_EXPORTS, shipped }, [...keys, `roles.screen-file-in-skill-or-workflow::${VIEW_FILE}`]);
    expect(r.known).toEqual([...keys].sort());
    expect(r.result.blocking).toEqual([]);
    expect(r.result.conform).toBe(true);
  });

  const stripped = (fs) => fs.map(({ rule, file, detail }) => ({ rule, file, detail }));

  it("a base finding of either rule maps to its crossing one to one; unknown wording maps to none", async () => {
    const m = await gate();
    expect(m.baseCrossingOf, "the check exports baseCrossingOf").toBeTypeOf("function");
    const rules = await import("../lib/conformance-rules.mjs");
    const skill = { name: AGENT, cinatra: { kind: "skill" } };
    const exp = rules.setupPageExportFindings({ ...skill, exports: BOTH_EXPORTS });
    const notYet = rules.setupPageExportFindings({ ...skill, exports: { ".": "./a.js", import: "./a.js" } });
    const ui = rules.uiImportFindings(skill, [VIEW_FILE, "src/other.ts"], (rel) => (rel === VIEW_FILE ? TWO_UI : 'export * from "@cinatra-ai/sdk-ui";\n'));
    const all = [...exp, ...notYet, ...ui];
    const items = all.map((f) => f.item);
    expect(items).toEqual([
      'exports["./settings-page"]',
      'exports["./setup-page"]',
      "exports",
      'imports["@cinatra-ai/sdk-ui"]',
      'imports["react"]',
      'imports["react-dom/client"]',
    ]);
    expect(stripped(all).map(m.baseCrossingOf)).toEqual(items);
    expect(new Set(all.map(m.findingKey)).size).toBe(all.length);
    expect(m.baseCrossingOf({ rule: UI_RULE, file: VIEW_FILE, detail: "some other wording" })).toBe(null);
    expect(m.baseCrossingOf({ rule: EXPORT_RULE, file: "package.json", detail: "some other wording" })).toBe(null);
    // a message of one rule under another rule's name names nothing
    expect(m.baseCrossingOf({ ...stripped(ui)[0], rule: EXPORT_RULE })).toBe(null);
  });

  it("the split of a recorded UI-import key: the same crossings are admitted; an equal-count substitution admits nothing", async () => {
    const m = await gate();
    expect(m.provenSplitKeys, "the check exports provenSplitKeys").toBeTypeOf("function");
    expect(m.baseCrossingOf, "the check exports baseCrossingOf").toBeTypeOf("function");
    const rules = await import("../lib/conformance-rules.mjs");
    const skill = { name: AGENT, cinatra: { kind: "skill" } };
    const read = () => rules.uiImportFindings(skill, [VIEW_FILE], () => TWO_UI);
    const base = { [AGENT]: { [`${UI_RULE}::${VIEW_FILE}`]: "example#1" } };
    const head = { [AGENT]: { [uiKey(VIEW_FILE, "react")]: "example#1", [uiKey(VIEW_FILE, "react-dom/client")]: "example#1" } };
    const args = { base, head, locksEqual: true, manifestOf: () => skill };
    expect(m.provenSplitKeys({ ...args, baseRead: () => stripped(read()), headRead: read })).toEqual([
      { pkg: AGENT, key: uiKey(VIEW_FILE, "react") },
      { pkg: AGENT, key: uiKey(VIEW_FILE, "react-dom/client") },
    ]);
    // the base reads react, the head reads react-dom/client only: one each, not the same crossing
    const sub = m.provenSplitKeys({
      ...args,
      head: { [AGENT]: { [uiKey(VIEW_FILE, "react-dom/client")]: "example#1" } },
      baseRead: () => stripped(read()).slice(0, 1),
      headRead: () => read().slice(1),
    });
    expect(sub).toEqual([]);
  });
});

describe("core's run enforces", () => {
  it("the core workflow sets CONFORMANCE_ENFORCE to \"1\"", () => {
    const text = readFileSync(WORKFLOW, "utf8");
    expect(text).toContain('CONFORMANCE_ENFORCE: "1"');
    expect(text).not.toContain('CONFORMANCE_ENFORCE: "0"');
  });

  it("records no finding: the list curator agent, the last package it recorded, has none left", async () => {
    const m = await gate();
    expect(m.parseBaseline(readFileSync(LIST, "utf8"))).toEqual({});
  });

  it("every entry of the list names the issue that removes it, and an entry that names none is refused", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    expect(m.BASELINE_REL).toBe(LIST_REL);
    const list = m.parseBaseline(readFileSync(LIST, "utf8"));
    for (const [pkg, entries] of Object.entries(list)) {
      for (const [key, issue] of Object.entries(entries)) {
        expect(issue, `${pkg}: ${key}`).toMatch(/^[a-z0-9][a-z0-9-]*#[1-9][0-9]*$/);
      }
    }
    expect(() => m.parseBaseline(JSON.stringify({ [AGENT]: { [HOST_RUN_KEY]: "" } }))).toThrow(/names no issue/);
    expect(() => m.parseBaseline(JSON.stringify({ [AGENT]: { [HOST_RUN_KEY]: "soon" } }))).toThrow(/names no issue/);
    expect(() => m.parseBaseline(JSON.stringify({ [AGENT]: [HOST_RUN_KEY] }))).toThrow();
  });
});

describe("the list in the run", () => {
  it("a recorded finding is KNOWN and the package conforms", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    const pkg = agentPackage({ tool: true });
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: { [AGENT]: { [LOOKUP_KEY]: "example#1" } } });
    expect(result.blocking).toEqual([]);
    expect(result.conform).toBe(true);
    expect(result.known.map((f) => `${f.rule}::${f.file}`)).toEqual([HOST_RUN_KEY]);
    expect(result.known[0].detail).toContain("example#1");
  });

  it("a finding the list does not record fails, also when the list records others", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    const pkg = agentPackage({ tool: true });
    const other = { "@example-org/other-agent": { [LOOKUP_KEY]: "example#1" } };
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: other });
    expect(result.conform).toBe(false);
    expect(result.blocking.map((f) => `${f.rule}::${f.file}`)).toEqual([HOST_RUN_KEY]);
    expect(result.known).toEqual([]);
  });

  it("a package recorded for a tool module that also declares cinatra.migrationsDir fails: the recorded tool finding does not cover it", async () => {
    const m = await gate();
    const pkg = agentPackage({ tool: true, migrationsDir: "./migrations" });
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: { [AGENT]: { [LOOKUP_KEY]: "example#1" } } });
    expect(result.conform).toBe(false);
    expect(result.blocking.map((f) => `${f.rule}::${f.file}`)).toEqual([MIGRATIONS_DIR_KEY]);
    // control: the recorded tool-module finding stays KNOWN
    expect(result.known.map((f) => `${f.rule}::${f.file}`)).toEqual([HOST_RUN_KEY]);
  });

  // A run reads only its own package's entries. The pinned packages, both locks
  // read by `pinnedPacks`, are the packages a list entry may name.
  it("every package the list records is a pinned package; a made-up package that is not pinned fails", async () => {
    const m = await gate();
    const { pinnedPacks } = await import("../../audit/lib/assert-extensions-cloned.mjs");
    const pinned = pinnedPacks(REPO_ROOT).map((p) => p.name);
    const list = m.parseBaseline(readFileSync(LIST, "utf8"));
    expect(m.knownFindingsOutsidePinned(list, pinned), "a recorded package that is not pinned: remove its entries from the list").toEqual([]);
    const stale = { ...list, "@example-org/gone-agent": { "roles.ui-import-in-agent-skill-or-workflow::src/view.tsx::imports[\"react\"]": "example#1" } };
    expect(m.knownFindingsOutsidePinned(stale, pinned)).toEqual(["@example-org/gone-agent"]);
  });

  it("a recorded entry whose finding is gone fails and says to remove the entry; an empty list leaves the package alone", async () => {
    const m = await gate();
    expect(m.parseBaseline, "the check exports parseBaseline").toBeTypeOf("function");
    const pkg = agentPackage({ tool: false });
    const result = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: { [AGENT]: { [LOOKUP_KEY]: "example#1" } } });
    expect(result.conform).toBe(false);
    expect(result.blocking).toHaveLength(1);
    expect(result.blocking[0].rule).toBe("baseline.recorded-finding-gone");
    expect(result.blocking[0].file).toBe("package.json");
    expect(result.blocking[0].detail).toContain("remove the entry from the list");
    // An extension repository's own run reads no list.
    const own = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, baseline: {} });
    expect(own.conform).toBe(true);
    expect(own.blocking).toEqual([]);
    // --strict ignores the list, its entries included.
    const strict = m.runConformanceGate({ packageDir: pkg, sdkRoot: REPO_ROOT, strict: true, baseline: { [AGENT]: { [LOOKUP_KEY]: "example#1" } } });
    expect(strict.conform).toBe(true);
  });
});

describe("the list against the base", () => {
  const ONE = { [AGENT]: { [LOOKUP_KEY]: "example#1" } };
  const TWO = { [AGENT]: { [LOOKUP_KEY]: "example#1", "roles.ui-import-in-agent-skill-or-workflow::src/view.ts": "example#2" } };
  const NAMES_LIST = `const LIST = "${LIST_REL}";\n`;

  /** A fixture repository: `base` files at origin/main, the head list on top; compared with the base named by the check's own variable. */
  async function compare({ base, headList, ref = "origin/main", unreadable = [] }) {
    const m = await gate();
    expect(m.checkBaselineAgainstBase, "the check exports checkBaselineAgainstBase").toBeTypeOf("function");
    const repo = makeFloorRepo({ base, head: { [LIST_REL]: headList } });
    temps.push(repo.root);
    for (const path of unreadable) dropContentAtBase(repo.root, path);
    const env = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", [m.BASELINE_BASE_VAR]: ref };
    return m.checkBaselineAgainstBase({ repoRoot: repo.root, env, headList: m.parseBaseline(JSON.stringify(headList)) });
  }

  it(
    "a list with an entry the base does not hold fails; a shrunk or emptied list passes",
    async () => {
      const grew = await compare({ base: { [LIST_REL]: ONE, [SCRIPT_REL]: NAMES_LIST }, headList: TWO });
      expect(grew.ok, grew.lines.join("\n")).toBe(false);
      expect(grew.status).toBe("grew");
      expect(grew.growth).toEqual([`${AGENT}: roles.ui-import-in-agent-skill-or-workflow::src/view.ts (the base does not hold it)`]);
      const shrunk = await compare({ base: { [LIST_REL]: TWO, [SCRIPT_REL]: NAMES_LIST }, headList: ONE });
      expect(shrunk.ok, shrunk.lines.join("\n")).toBe(true);
      expect(shrunk.status).toBe("held");
      const emptied = await compare({ base: { [LIST_REL]: ONE, [SCRIPT_REL]: NAMES_LIST }, headList: {} });
      expect(emptied.ok, emptied.lines.join("\n")).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "a split of the shared key that cannot be proven at the base (no pinned manifests on disk) fails as growth (cinatra#5424)",
    async () => {
      const shared = { [AGENT]: { [HOST_RUN_KEY]: "example#1" } };
      const split = { [AGENT]: { [toolKey("alpha")]: "example#1", [SERVER_ENTRY_KEY]: "example#1" } };
      const r = await compare({ base: { [LIST_REL]: shared, [SCRIPT_REL]: NAMES_LIST }, headList: split });
      expect(r.ok, r.lines.join("\n")).toBe(false);
      expect(r.status).toBe("grew");
      expect(r.growth).toEqual([`${AGENT}: ${SERVER_ENTRY_KEY} (the base does not hold it)`, `${AGENT}: ${toolKey("alpha")} (the base does not hold it)`]);
    },
    TIMEOUT,
  );

  it(
    "entries of a rule the base's rules do not name are admitted once; with the rule at the base, or with a moved pin, they are growth (cinatra#3828)",
    async () => {
      const RULES_REL = "scripts/extensions/lib/conformance-rules.mjs";
      const LOCKS = { "cinatra-required-extensions.lock.json": { pins: 1 }, "cinatra-dev-extensions.lock.json": { pins: 1 } };
      const NEW_KEY = "roles.made-up-new-rule::src/a.ts";
      const headList = { [AGENT]: { [LOOKUP_KEY]: "example#1", [NEW_KEY]: "example#2" } };
      const base = { [LIST_REL]: ONE, [SCRIPT_REL]: NAMES_LIST, ...LOCKS };
      const seeded = await compare({ base: { ...base, [RULES_REL]: 'export const R = "roles.another-rule";\n' }, headList });
      expect(seeded.ok, seeded.lines.join("\n")).toBe(true);
      expect(seeded.lines.join("\n")).toContain(`${AGENT}: ${NEW_KEY} is recorded with its new rule`);
      const known = await compare({ base: { ...base, [RULES_REL]: 'export const R = "roles.made-up-new-rule";\n' }, headList });
      expect(known.ok).toBe(false);
      expect(known.growth).toEqual([`${AGENT}: ${NEW_KEY} (the base does not hold it)`]);
      // a second new entry under a rule the base has stays growth beside the admitted one
      const mixed = await compare({ base: { ...base, [RULES_REL]: 'export const R = "roles.ui-import-in-agent-skill-or-workflow";\n' }, headList: { [AGENT]: { ...TWO[AGENT], [NEW_KEY]: "example#2" } } });
      expect(mixed.ok).toBe(false);
      expect(mixed.growth).toEqual([`${AGENT}: roles.ui-import-in-agent-skill-or-workflow::src/view.ts (the base does not hold it)`]);
      const m = await gate();
      expect(m.newRuleKeys({ base: ONE, head: headList, locksEqual: false, baseRulesText: "" })).toEqual([]);
      // The exact id: a new rule whose id only begins like a known one is new.
      const prefixKey = "roles.ui-import-in-agent::src/a.ts";
      expect(m.newRuleKeys({ base: ONE, head: { [AGENT]: { [prefixKey]: "example#3" } }, locksEqual: true, baseRulesText: 'export const R = "roles.ui-import-in-agent-skill-or-workflow";\n' })).toEqual([{ pkg: AGENT, key: prefixKey }]);
      expect(m.newRuleKeys({ base: ONE, head: headList, locksEqual: true, baseRulesText: null })).toEqual([]);
      // Quoted names count even in comments and in files the base rules import.
      for (const baseRulesText of ['// "roles.made-up-new-rule"\n', "export const R = 'roles.made-up-new-rule';\n", ["export {};\n", "export const R = 'roles.made-up-new-rule';\n"]]) {
        expect(m.newRuleKeys({ base: ONE, head: headList, locksEqual: true, baseRulesText })).toEqual([]);
      }
      const split = { ...base, [RULES_REL]: 'export * from "./more-rules.mjs";\n' };
      const imported = await compare({ base: { ...split, "scripts/extensions/lib/more-rules.mjs": "export const R = 'roles.made-up-new-rule';\n" }, headList });
      expect(imported.growth).toEqual([`${AGENT}: ${NEW_KEY} (the base does not hold it)`]);
      const unread = await compare({ base: split, headList });
      expect(unread.ok).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "a base with neither the list nor a script that names it is the introducing change; a base whose script names the list but lacks it fails closed; a base that does not resolve fails closed",
    async () => {
      const seed = await compare({ base: { [SCRIPT_REL]: "// the check, naming no list\n" }, headList: TWO });
      expect(seed.ok, seed.lines.join("\n")).toBe(true);
      expect(seed.lines.join("\n")).toContain("the introducing change");
      const noScript = await compare({ base: { "README.md": "x\n" }, headList: TWO });
      expect(noScript.ok, noScript.lines.join("\n")).toBe(true);
      const lost = await compare({ base: { [SCRIPT_REL]: NAMES_LIST }, headList: ONE });
      expect(lost.ok, lost.lines.join("\n")).toBe(false);
      expect(lost.status).toBe("unreadable");
      const nowhere = await compare({ base: { [LIST_REL]: ONE, [SCRIPT_REL]: NAMES_LIST }, headList: ONE, ref: "no-such-base-3828" });
      expect(nowhere.ok, nowhere.lines.join("\n")).toBe(false);
      expect(nowhere.status).toBe("unreadable");
    },
    TIMEOUT,
  );

  it.each([
    ["without a script", {}],
    ["with a script that does not name it", { [SCRIPT_REL]: "// the check, naming no list\n" }],
  ])("a list that cannot be read on the base fails closed: %s", async (_label, script) => {
    const r = await compare({ base: { [LIST_REL]: ONE, ...script }, headList: TWO, unreadable: [LIST_REL] });
    expect(r.ok, r.lines.join("\n")).toBe(false);
    expect(r.lines.join("\n")).toContain(`${LIST_REL} cannot be read on the base`);
  });

  it("CI runs the comparison in the Border floors step of gates.yml with that step's base", () => {
    const text = readFileSync(GATES, "utf8");
    const at = text.indexOf("- name: Border floors — base guard");
    expect(at, "the Border floors step is in gates.yml").toBeGreaterThan(-1);
    const step = text.slice(at, text.indexOf("- name:", at + 10));
    expect(step).toContain('export CONFORMANCE_BASELINE_BASE="$base"');
    expect(step).toContain("node scripts/extensions/conformance-gate.mjs --list-against-base || status=1");
  });
});

// The rules of the base are copied out of the base and run, so they must come with the files they import.
describe("a split is proven with the rules of the base and the files they import", () => {
  const PINNED = JSON.stringify({ name: AGENT, cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [], tools: [{ name: "alpha", module: "./cinatra/tools/alpha.json" }] } });
  const headList = JSON.stringify({ [AGENT]: { [toolKey("alpha")]: "example#1" } });
  // A made-up base reader of the form before one key per crossing (its finding names no item), with a value in a second file.
  const reader = (from) =>
    `import { FILE } from "${from}";\nexport const checkAgentKindRoles = (pkg) => pkg.cinatra.tools.map((t) => ({ rule: "roles.host-run-code-declared-in-agent", file: FILE, detail: \`a package of kind "agent" declares the tool \${JSON.stringify(t.name)}: made-up wording\` }));\n`;
  const NAMES = 'export const FILE = "package.json";\n';
  const at = {
    "in the package folder": ["packages/extensions/check/src/conformance-rules.mjs", "./names.mjs", "packages/extensions/check/src/names.mjs"],
    "at the old path": ["scripts/extensions/lib/conformance-rules.mjs", "../../audit/names.mjs", "scripts/audit/names.mjs"],
  };
  const baseOf = ([rules, from, names]) => ({
    [rules]: reader(from),
    [names]: NAMES,
    "cinatra-required-extensions.lock.json": "{}",
    "cinatra-dev-extensions.lock.json": "{}",
    [LIST_REL]: JSON.stringify({ [AGENT]: { [HOST_RUN_KEY]: "example#1" } }),
    "extensions/example-org/sample-agent/package.json": PINNED,
  });

  async function compare(files) {
    const m = await gate();
    const repo = makeFloorRepo({ base: files, head: { [LIST_REL]: headList } });
    temps.push(repo.root);
    const env = { GITHUB_EVENT_NAME: "", GITHUB_BASE_REF: "", [m.BASELINE_BASE_VAR]: "origin/main" };
    return m.checkBaselineAgainstBase({ repoRoot: repo.root, env, headList: m.parseBaseline(headList) });
  }

  it.each(Object.keys(at))("admits the split that the base's rules %s prove", async (where) => {
    const result = await compare(baseOf(at[where]));
    expect(result.lines.join("\n")).toContain("splits the base entry");
    expect(result).toMatchObject({ ok: true, status: "held" });
  }, TIMEOUT);

  it.each(Object.keys(at))("admits nothing when the base lacks a file that its rules %s import", async (where) => {
    const without = baseOf(at[where]);
    const names = at[where][2];
    delete without[names];
    const result = await compare(without);
    expect(result.lines).toContain(`[extension-conformance-gate] NOTICE — the split proof could not load the base rules, so no split is admitted: ${names} is not on the base "origin/main"`);
    expect(result.lines.join("\n")).not.toContain("splits the base entry");
    expect(result.ok).toBe(false);
  }, TIMEOUT);

  it("admits nothing when all the base files are present but the import fails", async () => {
    const layout = at["in the package folder"];
    const files = baseOf(layout);
    const names = layout[2];
    files[names] += 'throw new Error("invalid names in " + import.meta.url);\n';
    const result = await compare(files);
    expect(result.lines).toContain(`[extension-conformance-gate] NOTICE — the split proof could not load the base rules, so no split is admitted: invalid names in ${names}`);
    expect(result.lines.join("\n")).not.toContain("splits the base entry");
    expect(result.ok).toBe(false);
  }, TIMEOUT);
});
