// Four role rules core's own check read until now, in the shared rules (cinatra#3828):
// extension tool steps, UI dependencies, HITL declarations outside an agent, design
// primitive copies. Every package is made up.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("one copy of the constants", () => {
  it("core's own check takes EXTENSION_TOOL and HITL_FREE_KINDS from the shared rules", async () => {
    const core = await import("../../audit/agent-extension-code-gate.mjs");
    expect(core.EXTENSION_TOOL).toBe(rules.EXTENSION_TOOL);
    expect(core.HITL_FREE_KINDS).toBe(rules.HITL_FREE_KINDS);
  });
});
