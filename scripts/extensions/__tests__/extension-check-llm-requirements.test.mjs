// A written `cinatra.llmRequirements` is judged by its form alone (cinatra#7022).
// Every package is made up. Each case that expects no finding also spoils the
// same package, so it fails when the rule does not run.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RULE = "manifest.agent-llm-requirements-malformed";
const FLOW = { "cinatra/oas.json": '{ "component_type": "Flow" }' };
const ASSISTANT = { "cinatra/config.json": JSON.stringify({ assistant: { surfaces: ["chat"] } }) };
const BAD_FLOW = { "cinatra/oas.json": "{ no json" };

const textsOf = (entry, tree, kind = "agent") => ({
  "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.0.1", files: ["cinatra"], cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [], ...entry } }),
  ...tree,
});
const findings = (entry, tree = FLOW, kind = "agent") =>
  checkExtensionFiles(Object.entries(textsOf(entry, tree, kind)).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings.filter((f) => f.rule === RULE);
const written = (llmRequirements, tree) => findings({ llmRequirements }, tree);

describe("the form of a written cinatra.llmRequirements (cinatra#7022)", () => {
  it.each([
    ["a provider", [{ preferredProvider: "example-provider" }]],
    ["a capability", [{ capabilityRequired: "media_input" }]],
    ["both", [{ preferredProvider: "example", capabilityRequired: "function_tools" }]],
    ["a provider of 64 characters", [{ preferredProvider: "a".repeat(64) }]],
    ["two items", [{ capabilityRequired: "native_mcp" }, { preferredProvider: "example2" }]],
  ])("takes %s, and not the same entry with one more empty item", (_, entry) => {
    expect(written(entry)).toEqual([]);
    expect(written([...entry, {}])[0]?.detail).toContain(`has an item ${entry.length} without a key`);
  });

  it.each([
    ["null", null, "is not a list"],
    ["an object", { preferredProvider: "example" }, "is not a list"],
    ["an empty list", [], "is an empty list"],
    ["an item that is a text", ["example"], "has an item 0 that is not an object"],
    ["an item that is a list", [["example"]], "has an item 0 that is not an object"],
    ["another key", [{ preferredProvider: "example", preferredModel: "m" }], 'has an item 0 with the unknown key "preferredModel"'],
    ["a key every object inherits", [{ constructor: "example" }], 'has an item 0 with the unknown key "constructor"'],
    ["an unknown capability", [{ capabilityRequired: "other" }], "has an item 0 whose capabilityRequired"],
    ["a list of capabilities", [{ capabilityRequired: ["media_input"] }], "has an item 0 whose capabilityRequired"],
    ["a provider that is a number", [{ preferredProvider: 7 }], "has an item 0 whose preferredProvider"],
    ["an empty provider", [{ preferredProvider: "" }], "has an item 0 whose preferredProvider"],
    ["a provider of 65 characters", [{ preferredProvider: "a".repeat(65) }], "has an item 0 whose preferredProvider"],
    ["a provider in capitals", [{ preferredProvider: "Example" }], "has an item 0 whose preferredProvider"],
    ["a template value", [{ preferredProvider: "{{ provider }}" }], "has an item 0 whose preferredProvider"],
    ["a template condition", [{ preferredProvider: "{% if a %}one{% else %}two{% endif %}" }], "has an item 0 whose preferredProvider"],
    ["a template comment", [{ preferredProvider: "one{# note #}" }], "has an item 0 whose preferredProvider"],
    ["a bad second item", [{ preferredProvider: "example" }, { preferredProvider: "one two" }], "has an item 1 whose preferredProvider"],
  ])("advises on %s and says what form to write", (_, entry, why) => {
    const found = written(entry);
    expect(found.map((f) => [f.file, f.severity])).toEqual([["package.json", "advisory"]]);
    expect(found[0].detail).toContain(`cinatra.llmRequirements ${why}`);
    expect(found[0].detail).toContain("Write a list with at least one item");
    expect(found[0].detail).toContain("capabilityRequired (media_input, function_tools, native_mcp)");
  });

  it.each([
    ["a flow", FLOW],
    ["an assistant config and no flow", ASSISTANT],
    ["a flow that does not parse", BAD_FLOW],
    ["neither", {}],
  ])("judges the entry of an agent package with %s", (_, tree) => {
    expect(written([], tree)).toHaveLength(1);
    expect(written([{ preferredProvider: "example" }], tree)).toEqual([]);
  });

  it("does not ask for the entry, and does not compare it with the flow", () => {
    const flow = { "cinatra/oas.json": JSON.stringify({ component_type: "Flow", metadata: { cinatra: { llm: { preferredProvider: "openai" } } } }) };
    expect(findings({}, flow)).toEqual([]);
    expect(written([{ preferredProvider: "another-name" }], flow)).toEqual([]);
    expect(written([{}], flow)).toHaveLength(1);
  });

  it("judges agent packages only", () => {
    expect(findings({ llmRequirements: [] }, {}, "skill")).toEqual([]);
    expect(findings({ llmRequirements: [] }, {}, "agent")).toHaveLength(1);
  });

  it("is advice in the folder gate of the extension repositories too, and never blocks", () => {
    const root = mkdtempSync(join(tmpdir(), "written-requirements-"));
    try {
      for (const [rel, text] of Object.entries(textsOf({ llmRequirements: [] }, ASSISTANT))) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
      const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
      expect(result.infra, result.message).toBe(false);
      expect(result.advisory.filter((f) => f.rule === RULE)).toHaveLength(1);
      expect(result.blocking.filter((f) => f.rule === RULE)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
