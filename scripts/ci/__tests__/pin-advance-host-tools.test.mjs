// The pin-advance host-tool check (cinatra#3422, item 2): a pack tip whose
// flow calls a host tool the passthrough of this tree does not carry is
// refused. The suite exercises the pure core over two hand-written fixture
// flows, the static allowlist reader over this tree's own route, and the
// one-flow command-line form.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  changedPins,
  collectPassthroughHostTools,
  hostToolFindings,
  declaredConnectorPrefixes,
  readPassthroughAllowlist,
} from "../pin-advance-host-tools.mjs";
// Imported as a namespace so a missing export fails only the case that reads it.
import * as check from "../pin-advance-host-tools.mjs";
import { dropContentAtBase } from "../../audit/__tests__/floor-base-fixture.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = path.join(REPO_ROOT, "scripts/ci/pin-advance-host-tools.mjs");
const FIXTURES = fileURLToPath(new URL("./__fixtures__/pin-advance-host-tools/", import.meta.url));
const readFixture = (name) => JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8"));

const PACKAGE = "@cinatra-ai/fixture-agent";
const TIP = "c".repeat(40);
const BASE = "b".repeat(40);

const passthroughNode = (id, data) => ({
  component_type: "ApiNode",
  id,
  name: id,
  url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
  http_method: "POST",
  data,
});

describe("the allowlist reader over this tree's own route", () => {
  it("returns exactly the names the passthrough carries", () => {
    const allowlist = readPassthroughAllowlist(REPO_ROOT);
    expect([...allowlist].sort()).toEqual([
      // cinatra#6322: the author agent's proposal, filed from its publishing step.
      "agent_creation_request_propose",
      "agent_run_hitl_prompts_exclude",
      "agent_run_hitl_prompts_list",
      // cinatra#6834: later runs of other agents, started by a flow step without a model.
      "agent_runs_start_later",
      "artifact_content_read",
      "artifact_image_generate",
      "artifact_materialize",
      "artifact_page_capture",
      "artifacts_get",
      "artifacts_list",
      "dashboards_create",
      "extension_data",
      "extension_tool",
      "list_bind",
      "objects_classify",
      "objects_read",
      "objects_save",
      "objects_save_many",
      "objects_update",
      "run_decision_items_used",
      "run_folder_list",
      "run_folder_read",
      "run_folder_write",
      "run_refuse",
      "trigger_config_set",
    ]);
  });
});

describe("the allowlist reader over inline text", () => {
  const ROUTE = "src/app/api/agents/passthrough/route.ts";
  const route = [
    'import { SCOPED_TOOLS } from "@/lib/scoped";',
    "const ALLOWED_TOOLS = new Set([",
    '  "objects_save", // a comment, "not_a_name"',
    "  /* another comment */",
    "  ...SCOPED_TOOLS,",
    "]);",
  ].join("\n");

  it("resolves an imported set whose block spreads a same-file set and a same-file constant", () => {
    const files = {
      [ROUTE]: route,
      "src/lib/scoped.ts": [
        'const READ_TOOL = "artifacts_get";',
        "const ARTIFACT_READ_TOOLS = new Set<string>([READ_TOOL, 'artifacts_list']);",
        "export const SCOPED_TOOLS: ReadonlySet<string> = new Set<string>([",
        '  "extension_tool",',
        "  ...ARTIFACT_READ_TOOLS,",
        "]);",
      ].join("\n"),
    };
    const allowlist = readPassthroughAllowlist("/repo", {
      readText: (abs) => {
        const rel = path.relative("/repo", abs);
        if (!(rel in files)) throw new Error(`ENOENT ${rel}`);
        return files[rel];
      },
    });
    expect([...allowlist].sort()).toEqual(["artifacts_get", "artifacts_list", "extension_tool", "objects_save"]);
  });

  it("throws, naming the entry and the file, on a spread it cannot resolve", () => {
    const files = {
      [ROUTE]: route,
      "src/lib/scoped.ts": "export const SCOPED_TOOLS = new Set([...toolsFromSomewhere()]);",
    };
    const read = () =>
      readPassthroughAllowlist("/repo", {
        readText: (abs) => {
          const rel = path.relative("/repo", abs);
          if (!(rel in files)) throw new Error(`ENOENT ${rel}`);
          return files[rel];
        },
      });
    expect(read).toThrow(/\.\.\.toolsFromSomewhere\(\).*src\/lib\/scoped\.ts/);
  });

  it("throws on a spread of a name the route neither declares nor imports", () => {
    const files = { [ROUTE]: "const ALLOWED_TOOLS = new Set([...MYSTERY_TOOLS]);" };
    expect(() =>
      readPassthroughAllowlist("/repo", { readText: (abs) => files[path.relative("/repo", abs)] }),
    ).toThrow(/MYSTERY_TOOLS.*route\.ts/);
  });
});

describe("collectPassthroughHostTools", () => {
  it("reads only the passthrough nodes, and the extension tool's inner name is never a host tool", () => {
    const calls = collectPassthroughHostTools(readFixture("allowed-host-tool.oas.json"));
    expect(calls).toEqual([
      { nodeId: "save_object", tool: "objects_save" },
      { nodeId: "run_pack_tool", tool: "extension_tool" },
    ]);
  });

  it("returns a node whose data.tool is missing, not a string or a template as unreadable", () => {
    const calls = collectPassthroughHostTools({
      $referenced_components: {
        a: passthroughNode("no_tool", { input: {} }),
        b: passthroughNode("number_tool", { tool: 7 }),
        c: passthroughNode("template_tool", { tool: "{{ chosen_tool }}" }),
      },
    });
    expect(calls.map((c) => [c.nodeId, c.tool, typeof c.unreadable])).toEqual([
      ["no_tool", null, "string"],
      ["number_tool", null, "string"],
      ["template_tool", null, "string"],
    ]);
  });
});

// The URL forms of a step that calls the passthrough route: the one table the product's own test reads
// (packages/agents/src/__tests__/host-passthrough-url-one-rule-5542.test.ts, cinatra#4968). Only the exact
// form `{{CINATRA_BASE_URL}}/api/agents/passthrough` is the passthrough, as the product counts it
// (isHostPassthroughUrl); every other written form is refused by the compile (cinatra#5542), so the check
// does not read it. The model bridge route names no host tool and is not read either.
const URL_TABLE = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "packages/agents/src/__tests__/__fixtures__/host-passthrough-url-forms.json"), "utf8"),
);
const EXACT_PASSTHROUGH_URL = URL_TABLE.exact;
const OTHER_URL_FORMS = [...URL_TABLE.otherForms, ...URL_TABLE.unrelated, "{{CINATRA_BASE_URL}}/api/llm-bridge"];

describe("collectPassthroughHostTools: the URL forms of a passthrough step", () => {
  const stepAt = (url, data = { tool: "a_tool_the_host_does_not_carry", input: {} }) => ({
    $referenced_components: { a: { ...passthroughNode("form_step", data), url } },
  });

  it("isPassthroughUrl answers yes for the exact form of the shared table and no for every other", () => {
    expect(EXACT_PASSTHROUGH_URL).toBe("{{CINATRA_BASE_URL}}/api/agents/passthrough");
    expect(check.isPassthroughUrl(EXACT_PASSTHROUGH_URL)).toBe(true);
    for (const url of OTHER_URL_FORMS) expect(check.isPassthroughUrl(url), JSON.stringify(url)).toBe(false);
    for (const notAUrl of [undefined, null, 7, {}]) expect(check.isPassthroughUrl(notAUrl)).toBe(false);
  });

  it("reads a step at the exact form", () => {
    expect(collectPassthroughHostTools(stepAt(EXACT_PASSTHROUGH_URL))).toEqual([
      { nodeId: "form_step", tool: "a_tool_the_host_does_not_carry" },
    ]);
  });

  it("leaves a step at any other form unread", () => {
    for (const url of OTHER_URL_FORMS) {
      expect(collectPassthroughHostTools(stepAt(url)), JSON.stringify(url)).toEqual([]);
    }
  });

  it("refuses an unlisted tool named by a step at the exact form", () => {
    const allowlist = readPassthroughAllowlist(REPO_ROOT);
    const calls = collectPassthroughHostTools(stepAt(EXACT_PASSTHROUGH_URL));
    const result = hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist });
    expect(result.findings.map((f) => [f.nodeId, f.tool])).toEqual([["form_step", "a_tool_the_host_does_not_carry"]]);
  });
});

// cinatra#4968: the product and both copies of the check's rule give one answer for every form of the shared table.
describe("the product and the check read every URL form of the shared table alike", () => {
  const ALL_FORMS = [EXACT_PASSTHROUGH_URL, ...URL_TABLE.otherForms, ...URL_TABLE.unrelated];
  const loadProduct = () => import("../../../packages/agents/src/artifact-binding.ts");

  // red-first-pin: the product counts only the exact form of the shared table as the passthrough
  it("the product counts only the exact form of the shared table as the passthrough", async () => {
    const { isHostPassthroughUrl } = await loadProduct();
    for (const url of ALL_FORMS) expect(isHostPassthroughUrl(url), JSON.stringify(url)).toBe(url === EXACT_PASSTHROUGH_URL);
  });

  it("the pin-advance check answers as the product does for every form of the shared table", async () => {
    const { isHostPassthroughUrl } = await loadProduct();
    for (const url of ALL_FORMS) expect(check.isPassthroughUrl(url), JSON.stringify(url)).toBe(isHostPassthroughUrl(url));
  });

  // red-first-pin: the check's step reader in lib answers as the product does for every form of the shared table
  it("the check's step reader in lib answers as the product does for every form of the shared table", async () => {
    const { isHostPassthroughUrl } = await loadProduct();
    const lib = await import("../lib/passthrough-steps.mjs");
    for (const url of ALL_FORMS) expect(lib.isPassthroughUrl(url), JSON.stringify(url)).toBe(isHostPassthroughUrl(url));
  });
});

describe("collectPassthroughHostTools: a step's data as JSON text", () => {
  const stepWith = (data) => ({ $referenced_components: { a: passthroughNode("text_step", data) } });

  it("reads a JSON object held in a string like object data", () => {
    const text = JSON.stringify({ tool: "a_tool_the_host_does_not_carry", input: { name: "inner" } });
    expect(collectPassthroughHostTools(stepWith(text))).toEqual([
      { nodeId: "text_step", tool: "a_tool_the_host_does_not_carry" },
    ]);
    expect(collectPassthroughHostTools(stepWith(`  ${text}\n`))).toEqual([
      { nodeId: "text_step", tool: "a_tool_the_host_does_not_carry" },
    ]);
  });

  it("passes JSON text whose tool is on the allowlist and refuses JSON text whose tool is not", () => {
    const allowlist = readPassthroughAllowlist(REPO_ROOT);
    const findingsFor = (tool) =>
      hostToolFindings({
        packageName: PACKAGE,
        tip: TIP,
        calls: collectPassthroughHostTools(stepWith(JSON.stringify({ tool, input: {} }))),
        allowlist,
      });
    const allowed = [...allowlist][0];
    expect(findingsFor(allowed).findings).toEqual([]);
    expect(findingsFor(allowed).tools).toEqual([allowed]);
    expect(findingsFor("a_tool_the_host_does_not_carry").findings.map((f) => f.tool)).toEqual([
      "a_tool_the_host_does_not_carry",
    ]);
  });

  it("returns JSON text whose tool is a template as unreadable, naming the template", () => {
    const [call] = collectPassthroughHostTools(stepWith(JSON.stringify({ tool: "{{ chosen_tool }}" })));
    expect(call.tool).toBeNull();
    expect(call.unreadable).toContain("template");
  });

  it("returns text that is not a JSON object as unreadable, naming the text form", () => {
    for (const text of ["{{ payload }}", "not json", "[1, 2]", "\"objects_save\"", "7", "null", ""]) {
      const [call] = collectPassthroughHostTools(stepWith(text));
      expect(call.tool, text).toBeNull();
      expect(call.unreadable, text).toContain("text that is not a JSON object");
    }
  });

  it("does not read a second layer of JSON text: the product reads one", () => {
    const twice = JSON.stringify(JSON.stringify({ tool: "objects_save" }));
    const [call] = collectPassthroughHostTools(stepWith(twice));
    expect(call.tool).toBeNull();
    expect(call.unreadable).toContain("text that is not a JSON object");
  });

  it("the one-flow command line exits 1 on an unlisted tool in JSON text at the exact URL, and 0 on an allowed one", () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pin-advance-4968-")));
    try {
      const allowed = [...readPassthroughAllowlist(REPO_ROOT)][0];
      const flowFor = (tool) => ({
        $referenced_components: {
          a: passthroughNode("cli_step", JSON.stringify({ tool, input: {} })),
        },
      });
      const run = (tool) => {
        const file = path.join(dir, `${tool}.json`);
        writeFileSync(file, JSON.stringify(flowFor(tool)));
        return spawnSync(process.execPath, [SCRIPT, "--flow", file, "--package", PACKAGE, "--tip", TIP], {
          cwd: REPO_ROOT,
          encoding: "utf8",
        });
      };
      const refused = run("a_tool_the_host_does_not_carry");
      expect(refused.status).toBe(1);
      expect(refused.stdout).toContain('node "cli_step" calls host tool "a_tool_the_host_does_not_carry"');
      expect(run(allowed).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hostToolFindings", () => {
  const allowlist = readPassthroughAllowlist(REPO_ROOT);

  it("finds nothing in the allowed fixture and lists its two host tools", () => {
    const calls = collectPassthroughHostTools(readFixture("allowed-host-tool.oas.json"));
    const result = hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist });
    expect(result.findings).toEqual([]);
    expect(result.tools).toEqual(["extension_tool", "objects_save"]);
    // The inner name is on no host list, and it is never compared with one.
    expect(allowlist.has("a_tool_only_the_pack_declares")).toBe(false);
  });

  it("refuses the unlisted fixture with ONE line naming the package, the tip, the node and the tool", () => {
    const calls = collectPassthroughHostTools(readFixture("unlisted-host-tool.oas.json"));
    const result = hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist });
    expect(result.findings.map((f) => f.line)).toEqual([
      `pin-advance host-tool check: ${PACKAGE} at ${TIP} — node "call_unlisted" calls host tool ` +
        `"a_tool_the_host_does_not_carry", which the passthrough allowlist of this tree ` +
        "(src/app/api/agents/passthrough/route.ts) does not carry",
    ]);
  });

  it("refuses a pack-declared name used directly as a node's data.tool", () => {
    const calls = collectPassthroughHostTools({
      $referenced_components: {
        direct: passthroughNode("direct_call", { tool: "a_tool_only_the_pack_declares", input: {} }),
        wrapped: passthroughNode("wrapped_call", {
          tool: "extension_tool",
          input: { name: "a_tool_only_the_pack_declares", input: {} },
        }),
      },
    });
    const result = hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist });
    expect(result.findings.map((f) => [f.nodeId, f.tool])).toEqual([["direct_call", "a_tool_only_the_pack_declares"]]);
  });

  // cinatra#6461: the route also serves a tool outside its list when the tool's own registration declares
  // `passthroughStep` (cinatra#3745). Such a tool is accepted when its name lies under a name prefix a
  // connector the pack declares claims (`cinatra.mcpPrimitivePrefixes`), as the step-tools check reads it.
  it("accepts a tool under a prefix of a connector the pack declares, and only under it", () => {
    const calls = collectPassthroughHostTools({
      $referenced_components: {
        read: passthroughNode("sender_list", { tool: "made_up_mail_addresses_list", input: {} }),
      },
    });
    const underPrefix = hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist, connectorPrefixes: ["made_up_mail_"] }).findings;
    expect(underPrefix.some((f) => f.tool === "made_up_mail_addresses_list")).toBe(false);
    expect(underPrefix).toEqual([]);
    for (const connectorPrefixes of [[], ["other_"], ["made_up_mail_addresses_list"]]) {
      const result = hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist, connectorPrefixes });
      expect(result.findings.map((f) => f.nodeId), JSON.stringify(connectorPrefixes)).toEqual(["sender_list"]);
    }
  });

  it("reads the prefixes of the connectors a pack declares from their checkouts, and of nothing else", () => {
    const tree = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pin-advance-6461-")));
    try {
      const write = (rel, value) => {
        mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
        writeFileSync(path.join(tree, rel), JSON.stringify(value));
      };
      write("extensions/example-org/mail-connector/package.json", { cinatra: { kind: "connector", mcpPrimitivePrefixes: ["made_up_mail_"] } });
      write("extensions/example-org/notes-artifact/package.json", { cinatra: { kind: "artifact", mcpPrimitivePrefixes: ["notes_"] } });
      write("extensions/example-org/quiet-connector/package.json", { cinatra: { kind: "connector" } });
      const pack = {
        cinatra: {
          dependencies: [
            { packageName: "@example-org/mail-connector", kind: "connector" },
            { packageName: "@example-org/notes-artifact", kind: "artifact" },
            { packageName: "@example-org/quiet-connector", kind: "connector" },
            { packageName: "@example-org/absent-connector", kind: "connector" },
          ],
        },
      };
      expect(declaredConnectorPrefixes(tree, pack)).toEqual(["made_up_mail_"]);
      expect(declaredConnectorPrefixes(tree, {})).toEqual([]);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it("refuses an unreadable node rather than passing it", () => {
    const calls = collectPassthroughHostTools({
      $referenced_components: { a: passthroughNode("template_tool", { tool: "{{ chosen_tool }}" }) },
    });
    const result = hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].line).toContain('node "template_tool"');
  });
});

describe("changedPins", () => {
  const lock = (entries) => ({
    schemaVersion: 1,
    packages: Object.entries(entries).map(([packageName, resolvedSha]) => ({
      packageName,
      repo: `cinatra-ai/${packageName.split("/")[1]}`,
      resolvedSha,
    })),
  });

  it("separates changed, new, removed and unchanged entries", () => {
    const result = changedPins(
      lock({ "@cinatra-ai/moved": BASE, "@cinatra-ai/kept": BASE, "@cinatra-ai/gone": BASE }),
      lock({ "@cinatra-ai/moved": TIP, "@cinatra-ai/kept": BASE, "@cinatra-ai/added": TIP }),
    );
    expect(result.changed).toEqual([{ packageName: "@cinatra-ai/moved", from: BASE, to: TIP }]);
    expect(result.added).toEqual([{ packageName: "@cinatra-ai/added", to: TIP }]);
    expect(result.removed).toEqual([{ packageName: "@cinatra-ai/gone", from: BASE }]);
    expect(result.unchanged).toEqual(["@cinatra-ai/kept"]);
  });

  it("reads several lock files per side and refuses a malformed sha", () => {
    const result = changedPins(
      [lock({ "@cinatra-ai/a": BASE }), lock({ "@cinatra-ai/b": BASE })],
      [lock({ "@cinatra-ai/a": BASE }), lock({ "@cinatra-ai/b": TIP })],
    );
    expect(result.changed.map((c) => c.packageName)).toEqual(["@cinatra-ai/b"]);
    expect(() => changedPins(lock({ "@cinatra-ai/a": BASE }), lock({ "@cinatra-ai/a": "main" }))).toThrow(
      /@cinatra-ai\/a.*resolvedSha/,
    );
  });
});

describe("the one-flow command line", () => {
  const run = (fixture) =>
    spawnSync(
      process.execPath,
      [SCRIPT, "--flow", path.join(FIXTURES, fixture), "--package", PACKAGE, "--tip", TIP],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );

  it("exits 1 on the unlisted fixture and 0 on the allowed one", () => {
    const refused = run("unlisted-host-tool.oas.json");
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('node "call_unlisted" calls host tool "a_tool_the_host_does_not_carry"');
    const passed = run("allowed-host-tool.oas.json");
    expect(passed.status).toBe(0);
    expect(passed.stdout).toContain("extension_tool, objects_save");
  });

  it("exits 2 with its reason when the arguments are incomplete", () => {
    const result = spawnSync(process.execPath, [SCRIPT, "--flow"], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(result.status).toBe(2);
  });
});

describe("the per-pack route reading (cinatra#3664)", () => {
  // The route analyses a run takes once, in an order other than the tracked one.
  const analyses = (packModules) =>
    ["/chat", "/api/llm-bridge", "/sign-in", "/api/a2a", "/api/mcp"].map((route) => ({
      route,
      ok: true,
      missingCount: 0,
      extensionModulesByPack: {
        "@cinatra-ai/another-pack": 5,
        ...(packModules[route] ? { [PACKAGE]: packModules[route] } : {}),
      },
    }));
  const seventeen = { "/api/mcp": 17, "/chat": 17, "/api/a2a": 17, "/api/llm-bridge": 17 };

  it("the reading records a changed pack's reachable module count on each tracked route and adds no finding", () => {
    const reading = check.packRouteReading({ packageName: PACKAGE, tip: TIP, routes: analyses(seventeen) });
    expect(reading.packageName).toBe(PACKAGE);
    expect(reading.tip).toBe(TIP);
    expect(reading.perRoute).toEqual([
      { route: "/sign-in", modules: 0 },
      { route: "/api/mcp", modules: 17 },
      { route: "/chat", modules: 17 },
      { route: "/api/a2a", modules: 17 },
      { route: "/api/llm-bridge", modules: 17 },
    ]);
    expect(reading.line).toBe(
      `pin-advance host-tool check: ${PACKAGE} at ${TIP} — reachable modules on the tracked routes: ` +
        "/sign-in 0, /api/mcp 17, /chat 17, /api/a2a 17, /api/llm-bridge 17",
    );
    // A route that did not resolve, and one with missing imports, say so.
    const routes = analyses(seventeen).map((r) =>
      r.route === "/chat" ? { route: "/chat", ok: false } : r.route === "/api/a2a" ? { ...r, missingCount: 3 } : r,
    );
    const partial = check.packRouteReading({ packageName: PACKAGE, tip: TIP, routes });
    expect(partial.line).toContain("/chat unresolved");
    expect(partial.line).toContain("/api/a2a 17 (+3 missing)");
    // The reading is beside the host-tool comparison and adds no finding to it.
    const allowlist = readPassthroughAllowlist(REPO_ROOT);
    const calls = collectPassthroughHostTools(readFixture("allowed-host-tool.oas.json"));
    expect(hostToolFindings({ packageName: PACKAGE, tip: TIP, calls, allowlist }).findings).toEqual([]);
    expect(Object.keys(reading).sort()).toEqual(["line", "packageName", "perRoute", "tip"]);
  });

  it("a pack whose modules grow shows in the per-pack reading", () => {
    const before = check.packRouteReading({ packageName: PACKAGE, tip: TIP, routes: analyses(seventeen) });
    const after = check.packRouteReading({
      packageName: PACKAGE,
      tip: TIP,
      routes: analyses({ ...seventeen, "/chat": 19 }),
    });
    expect(before.perRoute.find((r) => r.route === "/chat").modules).toBe(17);
    expect(after.perRoute.find((r) => r.route === "/chat").modules).toBe(19);
    expect(after.line).not.toBe(before.line);
    expect(after.line).toBe(before.line.replace("/chat 17,", "/chat 19,"));
  });

  it("a counter that cannot load leaves the check's own exit code and reason unchanged", () => {
    // A copy of the check and the counter over a tree whose tsconfig.json is not JSON.
    const tree = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pin-advance-3664-")));
    try {
      mkdirSync(path.join(tree, "scripts", "ci", "lib"), { recursive: true });
      copyFileSync(path.join(REPO_ROOT, "scripts/route-graph.mjs"), path.join(tree, "scripts/route-graph.mjs"));
      copyFileSync(
        path.join(REPO_ROOT, "scripts/ci/lib/passthrough-steps.mjs"),
        path.join(tree, "scripts/ci/lib/passthrough-steps.mjs"),
      );
      copyFileSync(SCRIPT, path.join(tree, "scripts/ci/pin-advance-host-tools.mjs"));
      writeFileSync(path.join(tree, "tsconfig.json"), "{ not json");
      const result = spawnSync(process.execPath, [path.join(tree, "scripts/ci/pin-advance-host-tools.mjs"), "--flow"], {
        cwd: tree,
        encoding: "utf8",
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("pin-advance host-tool check: error — --flow needs a value");
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The pin-advance flow-version check (cinatra#4903): a pinned package whose
// flow (cinatra/oas.json) changed while its package version did not is refused.
// The module is loaded INSIDE each case, so a missing module fails that case
// alone. The extension repositories are made-up git repositories in a temp tree.

const loadFlowVersion = () => import("../pin-advance-flow-version.mjs");

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();

const FLOW_V1 = { component_type: "Flow", name: "fixture", steps: [{ id: "a", tool: "objects_save" }, { id: "b" }] };
const ROUTE_TEXT = 'const ALLOWED_TOOLS = new Set(["objects_save", "extension_tool"]);\n';

describe("the pin-advance flow-version check (cinatra#4903)", () => {
  const trees = [];
  afterEach(() => {
    for (const dir of trees.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A host tree with made-up extension repositories under extensions/<scope>/<name>.
  function makeTree() {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pin-flow-version-")));
    trees.push(root);
    const host = path.join(root, "host");
    mkdirSync(path.join(host, "src/app/api/agents/passthrough"), { recursive: true });
    writeFileSync(path.join(host, "src/app/api/agents/passthrough/route.ts"), ROUTE_TEXT);
    sh(host, "init", "-q");
    const tree = {
      host,
      // Commit `files` ({ path: text | object | null }) in package `name` and return the commit sha.
      commit(name, files) {
        const [scope, pkg] = name.slice(1).split("/");
        const dir = path.join(host, "extensions", scope, pkg);
        mkdirSync(path.join(dir, "cinatra"), { recursive: true });
        if (!existsSync(path.join(dir, ".git"))) sh(dir, "init", "-q");
        for (const [file, content] of Object.entries(files)) {
          const abs = path.join(dir, file);
          if (content === null) rmSync(abs, { force: true });
          else writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2));
        }
        sh(dir, "add", "-A");
        sh(dir, "commit", "-q", "--allow-empty", "-m", "fixture");
        return sh(dir, "rev-parse", "HEAD");
      },
      setLocks(pins) {
        const packages = Object.entries(pins).map(([packageName, resolvedSha]) => ({ packageName, repo: `cinatra-ai/${packageName.split("/")[1]}`, resolvedSha }));
        writeFileSync(path.join(host, "cinatra-dev-extensions.lock.json"), JSON.stringify({ schemaVersion: 1, packages }));
        writeFileSync(path.join(host, "cinatra-required-extensions.lock.json"), JSON.stringify({ schemaVersion: 1, packages: [] }));
      },
      // Commit the locks now in the tree as the base and return its sha.
      commitBase() {
        sh(host, "add", "cinatra-dev-extensions.lock.json", "cinatra-required-extensions.lock.json", "src");
        sh(host, "commit", "-q", "-m", "base");
        return sh(host, "rev-parse", "HEAD");
      },
    };
    return tree;
  }

  const A = "@made-up/agent-a";
  const B = "@made-up/agent-b";
  const pkgJson = (version) => ({ name: "x", version });

  // One package moved from a first to a second commit; returns the findings.
  async function moved(first, second) {
    const { flowVersionFindings } = await loadFlowVersion();
    const tree = makeTree();
    const from = tree.commit(A, first);
    tree.setLocks({ [A]: from });
    const base = tree.commitBase();
    const to = tree.commit(A, second);
    tree.setLocks({ [A]: to });
    return { ...flowVersionFindings(base, tree.host), from, to };
  }

  it("fails a flow that changed while the version stayed the same, with one line naming the package, both commits, the version and the remedy", async () => {
    const r = await moved(
      { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") },
      { "cinatra/oas.json": { ...FLOW_V1, steps: [] }, "package.json": pkgJson("1.0.0") },
    );
    expect(r.lines).toEqual([
      `pin-advance flow-version check: ${A} between ${r.from} and ${r.to} — cinatra/oas.json changed while the version in ` +
        "package.json stays 1.0.0; installations take a newer flow only by a newer version: raise the package's version " +
        "in its repository, then pin that commit",
    ]);
  });

  it("passes a flow that changed together with a raised version", async () => {
    const r = await moved(
      { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") },
      { "cinatra/oas.json": { ...FLOW_V1, steps: [] }, "package.json": pkgJson("1.0.1") },
    );
    expect(r.lines).toEqual([]);
  });

  it("passes a flow that was only reformatted (whitespace and key order)", async () => {
    const reordered = '{"steps":[{"tool":"objects_save","id":"a"},{"id":"b"}],"name":"fixture","component_type":"Flow"}';
    const r = await moved(
      { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") },
      { "cinatra/oas.json": reordered, "package.json": pkgJson("1.0.0") },
    );
    expect(r.lines).toEqual([]);
  });

  it("passes when no pin moved", async () => {
    const { flowVersionFindings } = await loadFlowVersion();
    const tree = makeTree();
    const sha = tree.commit(A, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") });
    tree.setLocks({ [A]: sha });
    const base = tree.commitBase();
    const result = flowVersionFindings(base, tree.host);
    expect(result.moved).toBe(0);
    expect(result.lines).toEqual([]);
  });

  it("passes a new pin and a removed pin", async () => {
    const { flowVersionFindings } = await loadFlowVersion();
    const tree = makeTree();
    const gone = tree.commit(B, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") });
    tree.setLocks({ [B]: gone });
    const base = tree.commitBase();
    const added = tree.commit(A, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") });
    tree.setLocks({ [A]: added });
    const result = flowVersionFindings(base, tree.host);
    expect(result.moved).toBe(0);
    expect(result.lines).toEqual([]);
  });

  it("passes a package with no flow file at either commit", async () => {
    const r = await moved({ "package.json": pkgJson("1.0.0") }, { "package.json": pkgJson("1.0.0"), "README.md": "changed" });
    expect(r.lines).toEqual([]);
  });

  it("fails a flow added or removed while the version stayed the same", async () => {
    const added = await moved({ "package.json": pkgJson("1.0.0") }, { "cinatra/oas.json": FLOW_V1 });
    expect(added.lines).toHaveLength(1);
    expect(added.lines[0]).toContain("cinatra/oas.json added while the version in package.json stays 1.0.0");
    const removed = await moved({ "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") }, { "cinatra/oas.json": null });
    expect(removed.lines).toHaveLength(1);
    expect(removed.lines[0]).toContain("cinatra/oas.json removed while the version in package.json stays 1.0.0");
  });

  it("fails a flow that is not valid JSON at the new commit with its own message", async () => {
    const r = await moved(
      { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") },
      { "cinatra/oas.json": "{ not json", "package.json": pkgJson("2.0.0") },
    );
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(new RegExp(`${A} between ${r.from} and ${r.to} — cinatra/oas.json at ${r.to} is not valid JSON \\(`));
  });

  it("fails a changed flow whose package.json carries no readable version", async () => {
    const r = await moved(
      { "cinatra/oas.json": FLOW_V1, "package.json": { name: "x" } },
      { "cinatra/oas.json": { ...FLOW_V1, steps: [] }, "package.json": { name: "x" } },
    );
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain("carries no readable version");
  });

  it("gives one line per offending package, in package-name order, and none for a package that raised its version", async () => {
    const { flowVersionFindings } = await loadFlowVersion();
    const tree = makeTree();
    const C = "@made-up/agent-c";
    const changedFlow = { ...FLOW_V1, steps: [] };
    const a1 = tree.commit(A, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") });
    const b1 = tree.commit(B, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("3.0.0") });
    const c1 = tree.commit(C, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("2.0.0") });
    tree.setLocks({ [A]: a1, [B]: b1, [C]: c1 });
    const base = tree.commitBase();
    const a2 = tree.commit(A, { "cinatra/oas.json": changedFlow });
    const b2 = tree.commit(B, { "cinatra/oas.json": changedFlow });
    const c2 = tree.commit(C, { "cinatra/oas.json": changedFlow, "package.json": pkgJson("2.0.1") });
    tree.setLocks({ [A]: a2, [B]: b2, [C]: c2 });
    const { lines } = flowVersionFindings(base, tree.host);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(`${A} between ${a1} and ${a2}`);
    expect(lines[0]).toContain("stays 1.0.0");
    expect(lines[1]).toContain(`${B} between ${b1} and ${b2}`);
    expect(lines[1]).toContain("stays 3.0.0");
  });

  it("reads an old commit a shallow checkout does not hold by fetching it from the origin", async () => {
    const { flowVersionFindings } = await loadFlowVersion();
    const tree = makeTree();
    const first = tree.commit(A, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") });
    const second = tree.commit(A, { "cinatra/oas.json": { ...FLOW_V1, steps: [] } });
    const [scope, name] = A.slice(1).split("/");
    const checkout = path.join(tree.host, "extensions", scope, name);
    const origin = `${checkout}-origin`;
    rmSync(origin, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", "--no-hardlinks", checkout, origin], { env: GIT_ENV });
    rmSync(checkout, { recursive: true, force: true });
    mkdirSync(checkout);
    sh(checkout, "init", "-q");
    sh(checkout, "remote", "add", "origin", origin);
    sh(checkout, "config", "uploadpack.allowAnySHA1InWant", "true");
    sh(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    sh(checkout, "fetch", "-q", "--depth", "1", "--no-tags", `file://${origin}`, second);
    sh(checkout, "checkout", "-q", "--detach", second);
    expect(() => sh(checkout, "cat-file", "-e", `${first}^{commit}`)).toThrow();
    tree.setLocks({ [A]: first });
    const base = tree.commitBase();
    tree.setLocks({ [A]: second });
    const { lines } = flowVersionFindings(base, tree.host);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${A} between ${first} and ${second}`);
    expect(lines[0]).toContain("stays 1.0.0");
  });

  it("refuses a moved pin whose checkout is missing rather than passing it", async () => {
    const { flowVersionFindings } = await loadFlowVersion();
    const tree = makeTree();
    tree.setLocks({ [A]: "a".repeat(40) });
    const base = tree.commitBase();
    tree.setLocks({ [A]: "d".repeat(40) });
    const { lines } = flowVersionFindings(base, tree.host);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("refused");
    expect(lines[0]).toContain("there is no checkout extensions/made-up/agent-a");
  });

  // The check's main program in the made-up tree, for a pin moved from `first` to
  // `second`; `file` is then taken out of the old or the new commit (cinatra#7543).
  function mainProgram(first, second, { side, file } = {}) {
    const tree = makeTree();
    for (const rel of ["scripts/route-graph.mjs", "scripts/ci/lib/passthrough-steps.mjs", "scripts/ci/pin-advance-host-tools.mjs", "scripts/ci/pin-advance-flow-version.mjs", "scripts/audit/lib/floor-base-guard.mjs"]) {
      mkdirSync(path.dirname(path.join(tree.host, rel)), { recursive: true });
      copyFileSync(path.join(REPO_ROOT, rel), path.join(tree.host, rel));
    }
    const from = tree.commit(A, first);
    tree.setLocks({ [A]: from });
    const base = tree.commitBase();
    const to = tree.commit(A, second);
    tree.setLocks({ [A]: to });
    const sha = side === "new" ? to : from;
    if (file) dropContentAtBase(path.join(tree.host, "extensions/made-up/agent-a"), file, sha);
    const r = spawnSync(process.execPath, [path.join(tree.host, "scripts/ci/pin-advance-flow-version.mjs"), "--base", base], { cwd: tree.host, encoding: "utf8" });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, sha };
  }
  const v1 = { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") };
  const v2 = { "cinatra/oas.json": { ...FLOW_V1, steps: [] }, "package.json": pkgJson("1.0.1") };

  it.each([
    ["old", "cinatra/oas.json"],
    ["old", "package.json"],
    ["new", "cinatra/oas.json"],
    ["new", "package.json"],
  ])("ends red and names the file when the %s commit holds %s and it cannot be read", (side, file) => {
    const r = mainProgram(v1, v2, { side, file });
    expect(r.out).toContain(`refused: cinatra/oas.json cannot be compared (${file} cannot be read at the commit ${r.sha})`);
    expect(r.status).toBe(1);
  });

  // red-first-pin: a commit without a flow and one without a package.json are read as absent
  it("a commit without a flow and one without a package.json are read as absent", () => {
    expect(mainProgram({ "package.json": pkgJson("1.0.0") }, { "package.json": pkgJson("1.0.1") }).status).toBe(0);
    const r = mainProgram({ "cinatra/oas.json": FLOW_V1 }, v2);
    expect(r.out).toContain("package.json carries no readable version at");
    expect(r.status).toBe(1);
  });

  it("the script's own command line runs both checks in one step and exits 0 when no pin moved", () => {
    const result = spawnSync(process.execPath, [SCRIPT, "--base", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(result.stdout).toContain("pin-advance host-tool check:");
    expect(result.stdout).toContain("pin-advance flow-version check: 0 moved pin(s)");
    expect(result.status).toBe(0);
  });

  it("runs inside the host-tool check's --base form: both report their own failure, neither hides the other", async () => {
    const tree = makeTree();
    const unlisted = (version) => ({
      "cinatra/oas.json": {
        $referenced_components: {
          n: { component_type: "ApiNode", id: "call_unlisted", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: `a_tool_the_host_does_not_carry_${version}` } },
        },
      },
      "package.json": pkgJson("1.0.0"),
    });
    const a1 = tree.commit(A, { "cinatra/oas.json": FLOW_V1, "package.json": pkgJson("1.0.0") });
    tree.setLocks({ [A]: a1 });
    const base = tree.commitBase();
    // Both fail: the new flow calls an unlisted host tool AND the version stayed.
    const a2 = tree.commit(A, unlisted(2));
    tree.setLocks({ [A]: a2 });
    const logged = [];
    const { main } = await import("../pin-advance-host-tools.mjs");
    const code = await main(["--base", base], { repoRoot: tree.host, log: (l) => logged.push(l) });
    expect(code).toBe(1);
    expect(logged.some((l) => l.startsWith("pin-advance host-tool check:") && l.includes("calls host tool"))).toBe(true);
    expect(logged.some((l) => l.startsWith("pin-advance flow-version check:") && l.includes("stays 1.0.0"))).toBe(true);
    // Only the version problem: the host-tool check passes, the flow-version check fails.
    const a3 = tree.commit(A, { "cinatra/oas.json": { ...FLOW_V1, steps: [] } });
    tree.setLocks({ [A]: a3 });
    sh(tree.host, "add", "-A");
    const loggedTwo = [];
    expect(await main(["--base", base], { repoRoot: tree.host, log: (l) => loggedTwo.push(l) })).toBe(1);
    expect(loggedTwo.some((l) => l.includes("calls host tool"))).toBe(false);
    expect(loggedTwo.some((l) => l.startsWith("pin-advance flow-version check:") && l.includes("stays 1.0.0"))).toBe(true);
    // Version raised: both pass.
    const a4 = tree.commit(A, { "cinatra/oas.json": { ...FLOW_V1, steps: [] }, "package.json": pkgJson("1.0.1") });
    tree.setLocks({ [A]: a4 });
    expect(await main(["--base", base], { repoRoot: tree.host, log: () => {} })).toBe(0);
  }, 120_000);
});
