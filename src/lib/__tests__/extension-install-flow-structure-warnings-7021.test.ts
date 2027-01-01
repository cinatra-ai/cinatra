// cinatra#7021: an agent with a fault in the build of its flow passes the gate of an
// installation, which returns the warning and no other one. The compile of the flow,
// which refuses some of these flows by itself, runs after the gate and not here; the
// look for warnings says what it refuses about a flow without an end step (cinatra#7704). The
// refusing half of the gate and the look for warnings both run as they are, over a
// package folder on the disk.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { enforceKindRoleRulesInertly } from "@/lib/extension-kind-role-install-gate";

type Json = Record<string, unknown>;

const root = mkdtempSync(join(tmpdir(), "flow-structure-warnings-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NAME = "@example-org/made-up-agent";
/** A README that meets the README contract. */
const README =
  "# Fixture\n\nA made-up extension package for the tests of the shared conformance check. It reads nothing outside its own folder and does nothing when it runs.\n\n## Works with\n\n- The shared conformance check\n\n## Capabilities\n\n- Stands in for a real extension package\n- Carries only the files a test gives it\n";
/** The fields that the manifest of an agent has besides, so that the package gets no other warning. */
const MANIFEST = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "t", sourceVersionId: "v", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null, dependencies: [] };
const ref = (id: string) => ({ $component_ref: id });

/** A sound flow; a test changes one part. */
const flow = (components: Json = {}, more: Json = {}): Json => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "made-up-agent",
  name: "Made up",
  metadata: { cinatra: { packageName: NAME, type: "leaf" } },
  inputs: [],
  outputs: [],
  start_node: ref("start"),
  nodes: [ref("start"), ref("end")],
  control_flow_connections: [],
  data_flow_connections: [],
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "start", inputs: [] },
    end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    ...components,
  },
  ...more,
});

/** Installs the agent with this flow, as far as the gate goes, and gives all its warnings. */
async function warningsOf(oas: Json) {
  const storeDir = mkdtempSync(join(root, "store-"));
  const files = {
    "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", sdkAbiRange: "^2", ...MANIFEST } }),
    "README.md": README,
    "cinatra/oas.json": JSON.stringify(oas),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(storeDir, path)), { recursive: true });
    writeFileSync(join(storeDir, path), content);
  }
  let removed = 0;
  const answer = await enforceKindRoleRulesInertly({ gcStoreDir: async () => void (removed += 1) }, { storeDir, packageName: NAME, isLiveDigest: () => false, expectedKind: "agent" });
  expect(removed).toBe(0);
  expect(answer.state).toBe("checked");
  return answer.state === "checked" ? answer.warnings : [];
}

describe("an agent with a fault in the build of its flow", () => {
  // red-first-expect: expected [] to deeply equal
  it.each<[string, Json, string, string, string?]>([
    ["an old field", flow({}, { componentType: "Flow" }), "flow.old-field", "legacy_field"],
    ["an approval flag that is a text", flow({ ask: { component_type: "AgentNode", id: "ask", metadata: { cinatra: { requiresApproval: "yes" } } } }), "flow.agent-step-field-invalid", "agent_node_field_invalid"],
    ["a reference to a component that is not there", flow({ ask: { component_type: "AgentNode", id: "ask", agent: ref("gone") } }), "flow.reference-without-target", "component_ref_unresolved"],
    ["a step listed twice", flow({}, { nodes: [ref("start"), ref("end"), ref("end")] }), "flow.node-listed-twice", "duplicate_node_reference"],
    ["two start steps", flow({ second: { component_type: "StartNode", id: "second" } }), "flow.start-step-not-one", "start_node_count"],
    ["two end steps", flow({ second: { component_type: "EndNode", id: "second" } }), "flow.end-step-not-one", "end_node_count"],
    ["no end step, and null in its place", flow({ end: null }), "flow.end-step-not-one", "end_node_count", "flow has no EndNode"],
  ])("passes the gate, and the warning is in its answer: %s", async (_what, oas, rule, code, compile) => {
    const refusedByCompile = { rule: "flow.compile-refused", severity: "warning", file: "cinatra/oas.json", message: expect.stringContaining(`An installation refuses this flow: ${compile}`), fix: expect.stringMatching(/\S/) };
    expect(await warningsOf(oas)).toEqual([
      ...(compile ? [refusedByCompile] : []),
      { rule, severity: "warning", file: "cinatra/oas.json", message: expect.stringContaining(`The application refuses this flow when an agent is written or changed there (${code}): `), fix: expect.stringMatching(/^In cinatra\/oas\.json, /) },
    ]);
  });

  it("passes the gate without a warning when the build is sound", async () => {
    expect(await warningsOf(flow())).toEqual([]);
  });
});
