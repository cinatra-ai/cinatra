// The rules about the manifest of an agent (cinatra#7704). Every package is made up. The
// installation's own functions judge each case, too.

import { describe, expect, it } from "vitest";
import { checkExtensionFiles, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { parseAgentPackageManifestForInstall } from "../../../packages/agents/src/verdaccio/package-contract";
import { buildAgentTemplateInstallSeed } from "../../../packages/agents/src/build-agent-template-seed";
import { resolveSuppliedPackageTree } from "../../../packages/extension-types/src/index";

const RULES = {
  field: "manifest.agent-field-invalid",
  libraries: "manifest.agent-top-level-dependencies",
  entrypoint: "manifest.agent-entrypoint",
  graph: "manifest.agent-graph-not-in-package",
};
const NAME = "@example-org/sample-agent";
const FIELDS = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "made-up", sourceVersionId: "made-up-1", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null };

const manifestOf = (cinatra = {}, pkg = {}) => ({ name: NAME, version: "0.1.0", license: "MIT", cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", ...FIELDS, ...cinatra }, ...pkg });
const bytesOf = (manifest) => [["package.json", JSON.stringify(manifest)], ["cinatra/oas.json", '{ "component_type": "Flow" }'], ["other.json", "{}"]].map(([path, text]) => [path, new TextEncoder().encode(text)]);
const findingsOf = (manifest) => checkExtensionFiles(bytesOf(manifest).map(([path, bytes]) => ({ path, bytes }))).findings;
const ofRules = (findings) => findings.filter((f) => Object.values(RULES).includes(f.rule)).map((f) => [f.rule, f.item ?? null]);
const own = (manifest) => ofRules(findingsOf(manifest));
/** The fields that the installation names in its refusal; empty when it takes the manifest. */
function refusedFields(manifest) {
  try {
    parseAgentPackageManifestForInstall(JSON.parse(JSON.stringify(manifest)), NAME);
    return [];
  } catch (err) {
    return err.missingFields;
  }
}

it("each rule is an error with a day and a sentence for the author, and a good agent has none", () => {
  const bad = { [RULES.field]: manifestOf({ riskLevel: "none" }), [RULES.libraries]: manifestOf({}, { dependencies: {} }), [RULES.entrypoint]: manifestOf({ entrypoint: "agent.json" }), [RULES.graph]: manifestOf({ executionProvider: "langgraph" }) };
  expect(Object.keys(bad).sort()).toEqual(Object.values(RULES).sort());
  for (const [rule, manifest] of Object.entries(bad)) {
    const found = findingsOf(manifest).filter((f) => Object.values(RULES).includes(f.rule));
    expect(found.map((f) => [f.rule, f.file])).toEqual([[rule, "package.json"]]);
    expect(found[0]).not.toHaveProperty("severity");
    expect(FIXES[rule]).toMatch(/^[A-Z].*\.$/);
    expect(Object.values(RULE_DAYS).flat()).toContain(rule);
  }
  expect(own(manifestOf())).toEqual([]);
});

describe("a field of the manifest", () => {
  const VALUES = {
    packageType: ["agent", "skill", "", null, 1],
    manifestVersion: [1, 2, "1", null],
    sourceTemplateId: ["a", " ", "", null, 1],
    sourceVersionId: ["a", "", null, 1],
    sourceVersionNumber: [1, 7, 0, -1, 1.5, "1", null, 1e300],
    riskLevel: ["low", "medium", "high", "critical", "Low", "none", null],
    hasApprovalGates: [true, false, "true", 0, null],
    toolAccess: [[], ["a", ""], [1], {}, "a", null],
    ownerOrgId: [null, "a", "", 1, false],
    type: ["leaf", "proxy", "orchestrator", "parallel", "supervisor", "iterative", "node", "flow", "Leaf", "", null],
    uiAdapter: ["ag-ui", "other", null],
    apiVersion: ["cinatra.ai/v1", "", 1, null],
    connectorDependencies: [{}, { "@example-org/a": "^1.0.0" }, { "@example-org/a": "" }, { "": "1" }, { "@example-org/a": 1 }, [], ["a"], "a", null],
  };
  const CASES = Object.entries(VALUES).flatMap(([field, values]) => [undefined, ...values].map((value) => [field, value]));

  it.each(CASES)("cinatra.%s with the value %j: as an installation decides", (field, value) => {
    const manifest = manifestOf({ [field]: value });
    const refused = refusedFields(manifest).length > 0;
    expect(own(manifest)).toEqual(refused ? [[RULES.field, `cinatra.${field}`]] : []);
  });

  it("has a finding of its own for each wrong one, with the form that it needs", () => {
    const manifest = manifestOf({ ...Object.fromEntries(Object.keys(FIELDS).map((field) => [field, undefined])) });
    expect(own(manifest).map(([, item]) => item).sort()).toEqual([...refusedFields(manifest)].sort());
    expect(findingsOf(manifest).find((f) => f.item === "cinatra.riskLevel").detail).toBe('cinatra.riskLevel is missing. Write "low", "medium", "high" or "critical".');
    expect(findingsOf(manifestOf({ riskLevel: "none" })).find((f) => f.rule === RULES.field).detail).toBe('cinatra.riskLevel is "none". Write "low", "medium", "high" or "critical".');
  });

  it("is quoted in the finding with 80 signs at most", () => {
    const [finding] = findingsOf(manifestOf({ riskLevel: "x".repeat(500) })).filter((f) => f.rule === RULES.field);
    expect(finding.detail).toContain(`cinatra.riskLevel is "${"x".repeat(79)}....`);
    expect(finding.detail).not.toContain("x".repeat(80));
  });

  it("is asked of an agent only", () => {
    expect(own({ ...manifestOf(), cinatra: { kind: "skill", apiVersion: "cinatra.ai/v1" } })).toEqual([]);
  });
});

it.each([["an empty map", {}], ["a map", { "made-up": "1" }], ["null", null]])("dependencies of an agent as %s: refused, as at an installation", (_, dependencies) => {
  const manifest = manifestOf({}, { dependencies });
  expect(refusedFields(manifest)).toEqual(["dependencies"]);
  expect(own(manifest)).toEqual([[RULES.libraries, null]]);
});

describe("the entrypoint of an agent", () => {
  it.each([undefined, null, "", "./", 1, "cinatra/oas.json", "./cinatra/oas.json", "other.json", "agent.json", "cinatra/agent.json", "././cinatra/oas.json"])("%j: as the reader of an upload decides", async (entrypoint) => {
    const manifest = manifestOf({ entrypoint });
    const refused = await resolveSuppliedPackageTree(new Map(bytesOf(manifest))).then(() => false, () => true);
    expect(own(manifest)).toEqual(refused ? [[RULES.entrypoint, null]] : []);
  });
});

it("the graph of a LangGraph agent cannot be in the package: refused, as at an installation; another provider is not judged", async () => {
  const manifest = manifestOf({ executionProvider: "langgraph" });
  expect(refusedFields(manifest)).toEqual([]);
  await expect(buildAgentTemplateInstallSeed({ extractedTempDir: "/made-up", packageName: NAME, packageVersion: "0.1.0", manifest })).rejects.toThrow("cannot supply the LangGraph graph");
  expect(own(manifest)).toEqual([[RULES.graph, null]]);
  for (const executionProvider of [undefined, "wayflow", "default", "made-up"]) expect(own(manifestOf({ executionProvider }))).toEqual([]);
});
