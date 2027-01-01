// A run refuses a model need that package.json does not state as the flow does (cinatra#3828).

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { runExtensionCheck } from "../../../packages/extensions/check/src/run-check.mjs";

const AGENT = resolve(fileURLToPath(import.meta.url), "../../../../packages/extensions/check/test-packages/agent-good");
const read = (path) => JSON.parse(readFileSync(resolve(AGENT, path), "utf8"));
const json = (value) => Buffer.from(JSON.stringify(value));

const NEED = { preferredProvider: "example-ai" };

/** The good test agent with a model need in its flow (`stated`) and in package.json (`written`). */
function agent(stated, written) {
  const flow = read("cinatra/oas.json");
  if (stated) flow.metadata = { ...flow.metadata, cinatra: { ...flow.metadata?.cinatra, llm: stated } };
  const manifest = read("package.json");
  if (written !== undefined) manifest.cinatra.llmRequirements = written;
  return [
    { path: "README.md", bytes: readFileSync(resolve(AGENT, "README.md")) },
    { path: "cinatra/oas.json", bytes: json(flow) },
    { path: "package.json", bytes: json(manifest) },
  ];
}

const needs = (findings) => findings.filter((finding) => finding.rule.startsWith("manifest.agent-llm-requirements-")).map(({ rule, severity }) => [rule, severity]);

describe("the model need of an agent in a run", () => {
  it.each([
    ["is missing", "missing", { preferredProvider: "example-ai" }, undefined],
    ["differs", "differs", { preferredProvider: "example-ai" }, [{ preferredProvider: "other-ai" }]],
    ["is malformed", "malformed", undefined, []],
  ])("is an error in a run when it %s", async (_label, kind, stated, written) => {
    const rule = `manifest.agent-llm-requirements-${kind}`;
    // Outside a run a missing entry is advice until core's pin of the author agent states its need (cinatra#6409).
    expect(needs(checkExtensionFiles(agent(stated, written)).findings)).toEqual([[rule, kind === "missing" ? "advisory" : undefined]]);
    const result = await runExtensionCheck({ files: agent(stated, written) });
    expect(result.state).toBe("checked");
    expect(needs(result.findings)).toEqual([[rule, "error"]]);
  });

  it("leaves other advice of the same run a warning", async () => {
    // A missing SDK version statement is advice of another rule.
    const pkg = read("package.json");
    const files = agent(NEED, undefined).map((file) =>
      file.path === "package.json" ? { path: file.path, bytes: json({ ...pkg, cinatra: { ...pkg.cinatra, sdkAbiRange: undefined } }) } : file,
    );
    const result = await runExtensionCheck({ files });
    expect(result.findings.map((finding) => [finding.rule, finding.severity])).toEqual([
      ["manifest.agent-llm-requirements-missing", "error"],
      ["manifest.sdk-abi-range-missing", "warning"],
    ]);
  });

  it("finds nothing where package.json states the need of the flow", async () => {
    const result = await runExtensionCheck({ files: agent(NEED, [NEED]) });
    expect(result).toEqual({ state: "checked", findings: [] });
  });
});
