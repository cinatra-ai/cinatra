// Five role rules of the shared check (cinatra#3828): extension tool steps, UI
// dependencies, HITL declarations outside an agent, design primitive copies, screen
// files of a skill or a workflow; and the rule that a manifest names a known kind.
// Every package is made up.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as rules from "../lib/conformance-rules.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TIMEOUT = 60_000;
const RULES = rules.MORE_ROLE_RULES ?? {};

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function packageOf({ kind, pkg = {}, cinatra = {}, tree = {} }) {
  const root = mkdtempSync(join(tmpdir(), "conformance-more-roles-"));
  temps.push(root);
  const all = {
    "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.0.1", license: "Apache-2.0", files: ["cinatra", "src"], ...pkg, cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [], ...cinatra } }),
    "README.md": "# Sample\n",
    ...tree,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

/** The findings of one rule over a made-up package, as `file::item`. */
function hits(rule, options) {
  expect(rule, "the rule has a name").toBeTypeOf("string");
  const result = runConformanceGate({ packageDir: packageOf(options), sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking.filter((f) => f.rule === rule).map((f) => (f.item === undefined ? f.file : `${f.file}::${f.item}`));
}

const toolStep = (id, data) => ({ id, component_type: "ApiNode", url: "/api/agents/passthrough", data });
const flowWith = (...nodes) => JSON.stringify({ component_type: "Flow", nodes });

describe("a flow step calls no extension_tool", () => {
  it("a step that calls extension_tool is a finding in a package of any kind", () => {
    const tree = { "cinatra/oas.json": flowWith(toolStep("file_rows", { tool: "extension_tool", input: { name: "rows" } })) };
    for (const kind of ["agent", "skill", "connector", "artifact"]) {
      expect(hits(RULES.extensionToolStep, { kind, tree }), kind).toEqual(['cinatra/oas.json::steps["file_rows"]']);
    }
  }, TIMEOUT);

  it("the data written as a JSON string is read too, and a step of another tool is no finding", () => {
    const tree = { "cinatra/flow.json": flowWith(toolStep("a", JSON.stringify({ tool: "extension_tool" })), toolStep("b", { tool: "artifacts_list" })) };
    expect(hits(RULES.extensionToolStep, { kind: "agent", tree })).toEqual(['cinatra/flow.json::steps["a"]']);
  }, TIMEOUT);

  it("a step it cannot read is a finding, never a pass; another JSON file that does not parse is left to its own rules", () => {
    const tree = { "cinatra/oas.json": flowWith(toolStep("x", "{not json"), toolStep("y", { tool: "{{ chosen }}" })), "cinatra/other.json": "{" };
    expect(hits(RULES.extensionToolStep, { kind: "agent", tree })).toEqual(['cinatra/oas.json::steps["x"]', 'cinatra/oas.json::steps["y"]']);
  }, TIMEOUT);

  it("an agent definition that does not parse is a finding, never a pass", () => {
    expect(hits(RULES.extensionToolStep, { kind: "agent", tree: { "cinatra/oas.json": "{" } })).toEqual(["cinatra/oas.json::json"]);
  }, TIMEOUT);
});

describe("an agent, a skill or a workflow declares no UI dependency", () => {
  it("a UI package in each dependency field, as an alias, and in a bundle field is a finding", () => {
    const pkg = {
      dependencies: { react: "^19" },
      peerDependencies: { "@cinatra-ai/sdk-ui": "*" },
      devDependencies: { "my-react": "npm:react-dom@19" },
      bundledDependencies: ["@cinatra-ai/design-primitives"],
    };
    expect(hits(RULES.uiDependency, { kind: "skill", pkg }).sort()).toEqual([
      'package.json::bundledDependencies["@cinatra-ai/design-primitives"]',
      'package.json::dependencies["react"]',
      'package.json::devDependencies["my-react"]',
      'package.json::peerDependencies["@cinatra-ai/sdk-ui"]',
    ]);
  }, TIMEOUT);

  it("an agent and a workflow are read; a connector and an artifact may depend on a UI package", () => {
    const pkg = { peerDependencies: { react: "^19" } };
    for (const kind of ["agent", "workflow"]) expect(hits(RULES.uiDependency, { kind, pkg }), kind).toEqual(['package.json::peerDependencies["react"]']);
    for (const kind of ["connector", "artifact"]) expect(hits(RULES.uiDependency, { kind, pkg }), kind).toEqual([]);
  }, TIMEOUT);

  it("a dependency field that is not an object is a finding, never a pass", () => {
    expect(hits(RULES.uiDependency, { kind: "agent", pkg: { dependencies: ["react"] } })).toEqual(["package.json::dependencies"]);
  }, TIMEOUT);
});

describe("a skill, a workflow or a connector declares no HITL step", () => {
  it("each cinatra.fieldRenderers entry of a skill, a workflow or a connector is a finding", () => {
    const cinatra = { fieldRenderers: [{ id: "made-up:pick", kind: "made-up" }] };
    for (const kind of ["skill", "workflow", "connector"]) expect(hits(RULES.hitlDeclaration, { kind, cinatra }), kind).toEqual(['package.json::cinatra.fieldRenderers["made-up:pick"]']);
  }, TIMEOUT);

  it("an agent, an artifact and a package that holds an agent definition may declare one", () => {
    const cinatra = { fieldRenderers: [{ id: "made-up:pick", kind: "made-up" }] };
    for (const kind of ["agent", "artifact"]) expect(hits(RULES.hitlDeclaration, { kind, cinatra }), kind).toEqual([]);
    expect(hits(RULES.hitlDeclaration, { kind: "skill", cinatra, tree: { "cinatra/oas.json": "{}" } })).toEqual([]);
  }, TIMEOUT);

  it("a cinatra.fieldRenderers that is not an array is a finding, never a pass", () => {
    expect(hits(RULES.hitlDeclaration, { kind: "connector", cinatra: { fieldRenderers: { pick: {} } } })).toEqual(["package.json::cinatra.fieldRenderers"]);
  }, TIMEOUT);
});

describe("an agent, a skill or a workflow keeps no copy of a design primitive", () => {
  it("a file under src/components/ui/ is a finding, a test file there is not", () => {
    const tree = { "src/components/ui/button.tsx": "export {};\n", "src/components/ui/icons/check.svg": "<svg/>\n", "src/components/ui/button.test.tsx": "export {};\n" };
    expect(hits(RULES.primitiveCopy, { kind: "skill", tree }).sort()).toEqual(["src/components/ui/button.tsx", "src/components/ui/icons/check.svg"]);
  }, TIMEOUT);

  it("a connector and an artifact may keep one; another folder is no finding", () => {
    const tree = { "src/components/ui/button.tsx": "export {};\n" };
    for (const kind of ["connector", "artifact"]) expect(hits(RULES.primitiveCopy, { kind, tree }), kind).toEqual([]);
    expect(hits(RULES.primitiveCopy, { kind: "skill", tree: { "src/components/button.tsx": "export {};\n" } })).toEqual([]);
  }, TIMEOUT);
});

describe("a skill or a workflow keeps no screen file", () => {
  it("a .tsx or .jsx file is a finding in any folder, published or not, whatever it imports; a test file and a script are not", () => {
    const tree = { "src/view.tsx": "export {};\n", "tools/preview.JSX": "export {};\n", "src/view.test.tsx": "export {};\n", "scripts/run.ts": "export {};\n", "scripts/run.py": "print(1)\n" };
    for (const kind of ["skill", "workflow"]) expect(hits(RULES.screenFile, { kind, tree }).sort(), kind).toEqual(["src/view.tsx", "tools/preview.JSX"]);
  }, TIMEOUT);

  it("a setup page is one finding, of the setup page rule", () => {
    const options = { kind: "skill", tree: { "src/setup-page.tsx": "export {};\n" } };
    expect(hits(RULES.screenFile, options)).toEqual([]);
    expect(hits("roles.setup-page-file-outside-connector", options)).toEqual(["src/setup-page.tsx"]);
  }, TIMEOUT);

  it("a connector and an artifact draw screens; an agent's file has its own rule", () => {
    const tree = { "src/view.tsx": "export {};\n" };
    for (const kind of ["connector", "artifact", "agent"]) expect(hits(RULES.screenFile, { kind, tree }), kind).toEqual([]);
    expect(hits(RULES.screenFile, { kind: "skill", tree: { ...tree, "cinatra/oas.json": "{}" } })).toEqual([]);
    expect(hits("roles.program-file-in-agent", { kind: "agent", tree })).toEqual(["src/view.tsx"]);
  }, TIMEOUT);
});

describe("a manifest names an extension kind the product knows", () => {
  const RULE = "manifest.kind-missing-or-unknown";

  it("no kind, an unknown one, another spelling and a value that is no string are findings", () => {
    for (const kind of [undefined, null, "", "plugin", "Agent", 5, ["agent"]]) expect(hits(RULE, { kind }), JSON.stringify(kind)).toEqual(["package.json"]);
  }, TIMEOUT);

  it("each known kind is no finding; a package without a cinatra block stays the one finding manifest.missing", () => {
    for (const kind of ["agent", "connector", "artifact", "skill", "workflow"]) expect(hits(RULE, { kind }), kind).toEqual([]);
    const root = packageOf({ kind: "agent" });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@example-org/sample", version: "0.0.1", license: "Apache-2.0" }));
    const found = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} }).blocking.map((f) => f.rule);
    expect(found).toContain("manifest.missing");
    expect(found).not.toContain(RULE);
  }, TIMEOUT);

  it("the known kinds are the SDK's; with the retired ones they are those of the stored rows", () => {
    const declared = /\n  kind: ("agent"[^;]*);/.exec(readFileSync(join(REPO_ROOT, "packages/sdk-extensions/src/manifest.ts"), "utf8"));
    expect([...rules.KNOWN_KINDS]).toEqual(declared[1].split(" | ").map((kind) => JSON.parse(kind)));
    const stored = /export const EXTENSION_KINDS = (\[[^\]]*\]) as const;/.exec(readFileSync(join(REPO_ROOT, "packages/extensions/src/canonical-types.ts"), "utf8"));
    expect([...rules.KNOWN_KINDS, ...rules.RETIRED_KINDS]).toEqual(JSON.parse(stored[1]));
  });
});

describe("the rules follow what the product reads", () => {
  const source = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");
  const at = (...rels) => rels.map((rel) => ({ rel }));

  it("the agent definition is the one file the product's discovery and its production seed load", () => {
    expect([...rules.AGENT_DEFINITION_PATHS]).toEqual(["cinatra/oas.json"]);
    const ingest = source("src/lib/git-native-agent-ingest.ts");
    expect(ingest, "the discovery reads its places elsewhere: update AGENT_DEFINITION_PATHS").toContain('const { DEFINITION_PLACES, classifyAgentSourceDirs } = await import("@cinatra-ai/agents/agent-source-dirs");');
    expect(ingest, "the discovery's condition changed: update AGENT_DEFINITION_PATHS").toContain("const presentIn = (dir: string) => DEFINITION_PLACES.filter((place) => existsSync(join(dir, place)));");
    expect(source("packages/agents/src/agent-source-dirs.ts"), "the places changed: update AGENT_DEFINITION_PATHS").toContain('export const DEFINITION_PLACES = ["cinatra/oas.json", "cinatra/agent.json", "agent.json"] as const;');
    expect(source("scripts/extensions/build-required-oas-seed.mjs"), "the seed's condition changed: update AGENT_DEFINITION_PATHS").toContain('const oasPath = path.join(cinatraDir, "oas.json");\n      if (!existsSync(oasPath)) continue;');
  });

  it("a package of any kind that holds the definition is an agent; an old definition file or another path makes none", () => {
    expect(rules.isAgentPack("agent", [])).toBe(true);
    for (const kind of ["connector", "skill", "artifact"]) expect(rules.isAgentPack(kind, at("cinatra/oas.json")), kind).toBe(true);
    expect(rules.isAgentPack("skill", at("cinatra/oas.json/x"))).toBe(true);
    expect(rules.isAgentPack("connector", at("cinatra/agent.json", "agent.json", "oas.json", "x/cinatra/oas.json", "cinatra/tools.json"))).toBe(false);
  });

  it("the content kinds are a closed list", () => {
    expect([...rules.CONTENT.extensions].sort()).toEqual([".csv", ".gif", ".ico", ".jpeg", ".jpg", ".json", ".md", ".png", ".svg", ".txt", ".webp", ".yaml", ".yml"]);
    expect([...rules.CONTENT.names].sort()).toEqual([".editorconfig", ".gitattributes", ".gitignore", ".npmignore", "LICENSE", "NOTICE"]);
    expect([...rules.CONTENT.topDirs]).toEqual([".github"]);
    expect(rules.isContent("nested/.github/x.mjs")).toBe(false);
  });

  it("a test file is one by its base name; no folder name decides", () => {
    for (const rel of ["src/a.test.ts", "src/a.test.browser.ts", "a.spec.mjs", "a.spec.node.mjs", "cinatra/tools/test/z.spec.sh"]) expect(rules.isTestFile(rel), rel).toBe(true);
    for (const rel of ["test/helper.mjs", "src/__tests__/a.ts", "cinatra/tools/test/send.mjs", "src/contest.ts", "src/latest.report.ts", "src/test.browser.ts", "a.test/run.browser.ts", "a.test", "a.test.", "test.mjs"]) expect(rules.isTestFile(rel), rel).toBe(false);
  });

  it("the published files may hold no test file, by the same name rule", () => {
    const files = ["src/a.test.ts", "src/a.test.browser.ts", "src/a.spec.node.mjs", "src/a.test.mts", "src/a.spec.cts", "src/a.test.browser.mts", "src/a.spec.node.cts", "src/__tests__/a.ts", "src/latest.browser.mts", "src/test.cts"];
    expect(rules.checkPacklist({ files: ["src"] }, { files, error: null }, () => false).map((f) => f.file)).toEqual(files.slice(0, 8));
  });

  it("the UI packages are the ones the host serves, and the dependency fields are the ones the inventory reads", () => {
    expect([...rules.UI_PACKAGES]).toEqual(["react", "react-dom", "@cinatra-ai/sdk-ui", "@cinatra-ai/design-primitives"]);
    expect(source("packages/sdk-extensions/src/artifact-client-bundle.ts"), "the host's primitives module changed its name: update UI_PACKAGES").toContain('export const HOST_DESIGN_PRIMITIVES_MODULE = "@cinatra-ai/design-primitives";');
    expect(source("scripts/extensions/inventory.mjs"), "the inventory reads other fields: update DEPENDENCY_FIELDS").toContain("...(pkg?.dependencies ?? {}),\n    ...(pkg?.peerDependencies ?? {}),\n    ...(pkg?.optionalDependencies ?? {}),");
  });
});
