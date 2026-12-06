/**
 * THE FLOW CHECKS READ THE SAVE-MANY STEP AS A WRITE (cinatra#5668).
 *
 * `objects_save_many` saves records through the passthrough, so the checks that
 * read a passthrough write step read it too: the write-dataflow warning
 * (OAS-RUNTIME-010), the read-only mislabel warning (OAS-RUNTIME-011) and the
 * undeclared-type warning (OAS-RUNTIME-013). Every package and type below is a
 * made-up one under the scope `example-org`.
 *
 *   pnpm --filter @cinatra-ai/agents exec vitest run src/__tests__/oas-runtime-objects-save-many-write-5668.test.ts
 */
import { describe, expect, it } from "vitest";

import {
  scanOasForArtifactParityFindings,
  scanOasForUndeclaredTypeSaves,
} from "../validate-oas-runtime-invariants";

const TOOL = "objects_save_many";
const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";

/** A flow with one save-many step; `items` is consumed but neither sourced nor defaulted. */
function flowWithSaveMany(typeId = "@example-org/example-artifacts:entry"): Record<string, unknown> {
  return {
    component_type: "Flow",
    id: "flow",
    inputs: [],
    start_node: { $component_ref: "start" },
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", inputs: [] },
      writer: {
        component_type: "ApiNode",
        id: "writer",
        url: PASSTHROUGH,
        http_method: "POST",
        data: { tool: TOOL, input: { type: typeId, items: "{{ items }}" } },
        inputs: [{ title: "items", type: "string" }],
      },
      end: { component_type: "EndNode", id: "end", outputs: [] },
    },
  };
}

describe("the flow checks read objects_save_many as a passthrough write", () => {
  it("warns when an input the step consumes has no sourcing edge and no default (OAS-RUNTIME-010)", () => {
    const ten = scanOasForArtifactParityFindings(flowWithSaveMany()).filter((f) => f.code === "OAS-RUNTIME-010");
    expect(ten).toHaveLength(1);
    expect(ten[0]!.message).toContain(`tool "${TOOL}"`);
    expect(ten[0]!.message).toContain('"items"');
  });

  it("warns when the step is labelled read_only (OAS-RUNTIME-011)", () => {
    const oas = {
      $referenced_components: {
        n: {
          component_type: "ApiNode",
          id: "n",
          url: PASSTHROUGH,
          data: { tool: TOOL, input: {} },
          metadata: { cinatra: { riskClass: "read_only" } },
        },
      },
    };
    const eleven = scanOasForArtifactParityFindings(oas).filter((f) => f.code === "OAS-RUNTIME-011");
    expect(eleven).toHaveLength(1);
    expect(eleven[0]!.message).toContain(`write tool "${TOOL}"`);
  });

  it("warns when the step saves a type the agent neither declares nor depends on (OAS-RUNTIME-013)", () => {
    const findings = scanOasForUndeclaredTypeSaves(flowWithSaveMany("@example-org/other-artifacts:entry"), {
      produces: ["@example-org/example-artifacts"],
      dependsOn: [],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.code).toBe("OAS-RUNTIME-013");
    expect(findings[0]!.message).toContain(`tool "${TOOL}"`);
    expect(findings[0]!.message).toContain("@example-org/other-artifacts");
  });

  it("does not warn when the step saves a type the agent declares", () => {
    const findings = scanOasForUndeclaredTypeSaves(flowWithSaveMany(), {
      produces: ["@example-org/example-artifacts"],
      dependsOn: [],
    });
    expect(findings).toHaveLength(0);
  });
});
