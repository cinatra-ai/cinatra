// cinatra#7704: an agent that only declares an assistant cannot be installed today, because
// every agent install reads cinatra/oas.json. The check says so: a warning in a repository
// check and at an installation, an error in a submission. Every package here is made up.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkExtensionFiles, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import { compilableFlow } from "./compilable-flow.mjs";

const RULE = "manifest.agent-assistant-without-oas";
const DETAIL = "cannot be installed: the package holds no cinatra/oas.json. An installation reads the flow of each agent from that file.";
const WARNING = { rule: RULE, file: "cinatra/oas.json", severity: "advisory", detail: DETAIL };
const CONFIG = "cinatra/config.json";
const OAS = "cinatra/oas.json";
const ASSISTANT = {
  formatVersion: 1,
  assistant: { abiVersion: 1, displayName: "Made up", preferredTag: "made-up", persona: "Helps.", skillBundle: [], launch: { kind: "local" }, delivery: { kind: "host-runtime" } },
};
// A flow that an installation takes, so the check has nothing to say about it.
const FLOW = compilableFlow();
const AGENT_FIELDS = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "made-up", sourceVersionId: "made-up-1", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null };
const README =
  "# Fixture\n\nA made-up extension package for the tests of the shared conformance check. It reads nothing outside its own folder and does nothing when it runs.\n\n## Works with\n\n- The shared conformance check\n\n## Capabilities\n\n- Stands in for a real extension package\n- Carries only the files a test gives it\n";

/** The files of an agent, or of another kind; a value that is no text is written as JSON. */
function packageOf(more = {}, { kind = "agent", files = ["cinatra"] } = {}) {
  const fields = kind === "agent" ? AGENT_FIELDS : {};
  const all = {
    "package.json": { name: "@example-org/made-up-agent", version: "0.1.0", license: "Apache-2.0", files, cinatra: { ...fields, kind, apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2" } },
    "README.md": README,
    ...more,
  };
  return Object.entries(all).map(([path, value]) => [path, typeof value === "string" ? value : JSON.stringify(value)]);
}

const listOf = (entries) => entries.map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
const agentRules = (findings) => findings.filter((f) => f.rule.startsWith("manifest.agent-"));
const inList = (entries) => agentRules(checkExtensionFiles(listOf(entries)).findings);
const inSubmission = async (entries) => agentRules(await findingsOf({ files: listOf(entries) }));

const roots = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
/** The repository check over the same files in a folder. */
function inRepository(entries) {
  const root = mkdtempSync(join(tmpdir(), "assistant-without-oas-"));
  roots.push(root);
  for (const [rel, text] of entries) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const sdkRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const result = runConformanceGate({ packageDir: root, sdkRoot, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return { conform: result.conform, blocking: agentRules(result.blocking), advisory: agentRules(result.advisory) };
}

describe("an agent that declares an assistant and holds no flow", () => {
  it("gets one warning, and none once it holds cinatra/oas.json", () => {
    expect(inList(packageOf({ [CONFIG]: ASSISTANT }))).toEqual([WARNING]);
    expect(inList(packageOf({ [CONFIG]: ASSISTANT, [OAS]: FLOW }))).toEqual([]);
  });

  it("is refused by a submission, which takes it with cinatra/oas.json", async () => {
    expect(await inSubmission(packageOf({ [CONFIG]: ASSISTANT }))).toEqual([{ ...WARNING, severity: "error" }]);
    expect(await inSubmission(packageOf({ [CONFIG]: ASSISTANT, [OAS]: FLOW }))).toEqual([]);
  });

  it("gets the warning in a repository check, which stays green", () => {
    expect(inRepository(packageOf({ [CONFIG]: ASSISTANT }))).toEqual({ conform: true, blocking: [], advisory: [WARNING] });
    expect(inRepository(packageOf({ [CONFIG]: ASSISTANT, [OAS]: FLOW }))).toEqual({ conform: true, blocking: [], advisory: [] });
  });

  it("gets the warning with its cure when the flow is in the checkout and is not published", () => {
    const { advisory } = inRepository(packageOf({ [CONFIG]: ASSISTANT, [OAS]: FLOW }, { files: [CONFIG] }));
    expect(advisory.map((f) => f.rule)).toEqual([RULE]);
    expect(advisory[0].detail.startsWith(DETAIL), advisory[0].detail).toBe(true);
    expect(advisory[0].detail).toContain('add "cinatra" to package.json "files"');
  });

  it.each([
    ["an assistant block that the schema refuses", { [CONFIG]: { formatVersion: 1, assistant: {} } }, ["manifest.agent-assistant-config-invalid", RULE]],
    ["an access block beside the assistant", { [CONFIG]: { ...ASSISTANT, access: { scope: { default: "user" } } } }, ["manifest.agent-assistant-executor-exclusive", RULE]],
    ["a flow under other capitals", { [CONFIG]: ASSISTANT, "cinatra/OAS.json": FLOW }, [RULE]],
  ])("gets the warning beside what the check says about %s", (_what, files, rules) => {
    expect(inList(packageOf(files)).map((f) => f.rule)).toEqual(rules);
  });

  it("gets the warning beside the error for a config that is not published", () => {
    const { blocking, advisory } = inRepository(packageOf({ [CONFIG]: ASSISTANT }, { files: ["README.md"] }));
    expect(blocking.map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-unpublished"]);
    expect(advisory.map((f) => f.rule)).toEqual([RULE]);
  });

  it("leaves every other package without it", () => {
    // An agent with nothing has its own finding, which offers no assistant as a cure any more.
    expect(inList(packageOf()).map((f) => [f.rule, f.detail])).toEqual([
      ["manifest.agent-missing-oas", "agent extensions must ship cinatra/oas.json, the agent's one definition file: no installation takes an agent without it."],
    ]);
    expect(inList(packageOf({ [CONFIG]: ASSISTANT, "cinatra/agent.json": FLOW })).map((f) => f.rule)).toEqual(["manifest.agent-missing-oas"]);
    expect(inList(packageOf({ [CONFIG]: "{ not json" })).map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-invalid"]);
    for (const kind of ["skill", "connector", "artifact"]) {
      expect(inList(packageOf({ [CONFIG]: ASSISTANT }, { kind })), kind).toEqual([]);
    }
  });

  it("has a day and a sentence for the author", () => {
    expect(Object.values(RULE_DAYS).flat()).toContain(RULE);
    expect(FIXES[RULE]).toBe("Ship the flow of the agent as cinatra/oas.json in the published files. An assistant without a flow cannot be installed yet.");
  });
});
