/**
 * cinatra#6464: a flow whose MapNode saves each item of a list with one
 * passthrough step passes the compile, the install findings and the rule check,
 * and the step inside the MapNode is a step of the flow the host can bind a
 * call to.
 *
 * The flow is the made-up one the flow runtime half runs
 * (docker/wayflow/tests/test_bridge_declared_failure_no_retry.py) and the route
 * half saves through (flow-step-save-origin-6464.integration.test.ts).
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/map-node-save-each-validates-6464.test.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { compileOasAgentJson } from "../oas-compiler";
import { validateOasAgentJson } from "../validate-agent-json";
import { hasApiNodeStep, scanOasForInstallFindings } from "../validate-oas-runtime-invariants";

const FLOW_PATH = path.resolve(__dirname, "../../../../docker/wayflow/tests/fixtures/map_node_save_each_contact.json");
const flow = JSON.parse(readFileSync(FLOW_PATH, "utf8")) as Record<string, unknown>;

describe("a MapNode that saves each item of a list", () => {
  // red-first-pin: compiles, and neither the rule check nor the install findings refuse it
  it("compiles, and neither the rule check nor the install findings refuse it", async () => {
    const compiled = await compileOasAgentJson({ packageName: "@example-org/example-agent", oasSourcePath: FLOW_PATH });
    expect(compiled.ok, JSON.stringify(compiled).slice(0, 600)).toBe(true);
    expect(validateOasAgentJson(flow)).toEqual([]);
    expect(scanOasForInstallFindings(flow)).toEqual([]);
  });

  // red-first-pin: holds the step inside the MapNode as a step of the flow
  it("holds the step inside the MapNode as a step of the flow", () => {
    expect(hasApiNodeStep(flow, "save_pointer")).toBe(true);
    expect(hasApiNodeStep(flow, "save_another")).toBe(false);
  });
});
