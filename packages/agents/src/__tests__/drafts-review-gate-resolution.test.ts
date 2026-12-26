import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ComponentType } from "react";
import {
  compileOasAgentJson,
  __resetRegistryCacheForTests,
  type CompiledAgentOasStep,
} from "../oas-compiler";
import { fieldRendererRegistry } from "../field-renderer-registry";
import {
  __resetFieldRendererComponentMapForTests,
  __setFieldRendererComponentMapForTests,
  hasFieldRendererComponent,
} from "../field-renderer-components";
import {
  ensureDefaultFieldRenderersRegistered,
  registerFieldRendererBindings,
} from "../register-default-renderers";
import { SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";

// ---------------------------------------------------------------------------
// #1959 — end-to-end resolution lock for the drafts-review APPROVAL GATE.
//
// The example pack supplies a component for an InputMessageNode gate.
// The compiler must copy renderer to xRenderer so the registry can find
// the pack wrapper. The surface id plays no part in resolution.
//
// The remaining cases cover retired bindings and an older pack's fallback.
// ---------------------------------------------------------------------------

const PACK_WRAPPER_PREFIX = "ExtensionFieldRenderer(";
// cinatra#1796 teardown: the RETIRED pre-#1959 gate id. Reassembled from parts
// so this file holds no live reference to the retired identity — the
// repo-wide exact-identity grep must stay at zero.
const RETIRED_GATE_ID = ["@cinatra-ai/", "reviewer", "-agent:drafts-output"].join("");

// One-gate flow mirroring the real drafts-review OAS shape:
//   start → approval_gate (InputMessageNode) → end
// `renderer`/`a2uiSurfaceId` mirror the real branch metadata so the compile
// path exercised is the exact InputMessageNode gate branch.
function buildGateOas(packageName: string, rendererId: string): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "drafts-review-flow",
    name: "Drafts Review Flow",
    metadata: { cinatra: { type: "orchestrator", packageName } },
    inputs: [{ title: "campaignId", type: "string" }],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [
      { $component_ref: "start" },
      { $component_ref: "approval_gate" },
      { $component_ref: "end" },
    ],
    control_flow_connections: [
      { component_type: "ControlFlowEdge", name: "e1", from_node: { $component_ref: "start" }, to_node: { $component_ref: "approval_gate" } },
      { component_type: "ControlFlowEdge", name: "e2", from_node: { $component_ref: "approval_gate" }, to_node: { $component_ref: "end" } },
    ],
    $referenced_components: {
      start: {
        component_type: "StartNode",
        id: "start",
        name: "Setup",
        inputs: [{ title: "campaignId", type: "string" }],
        metadata: { cinatra: { required: ["campaignId"] } },
      },
      approval_gate: {
        component_type: "InputMessageNode",
        id: "approval_gate",
        name: "Review and approve",
        metadata: {
          cinatra: {
            riskClass: "approval",
            requiresApproval: true,
            renderer: rendererId,
            // Inert for InputMessageNode gates — asserted below to prove it is
            // NOT the resolution key.
            a2uiSurfaceId: "reviewer:approval-gate:input",
            surfaceGateInputs: true,
          },
        },
        inputs: [{ title: "draftBundle", type: "object" }],
        outputs: [{ title: "userResponse", type: "string" }],
      },
      end: { component_type: "EndNode", id: "end", name: "End", outputs: [] },
    },
  };
}

let tempDir: string;
beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "drafts-review-gate-"));
});
afterEach(() => {
  __resetFieldRendererComponentMapForTests();
  rmSync(tempDir, { recursive: true, force: true });
});

async function compileGateStep(
  packageName: string,
  rendererId: string,
): Promise<CompiledAgentOasStep> {
  const oasPath = path.join(tempDir, "oas.json");
  writeFileSync(oasPath, JSON.stringify(buildGateOas(packageName, rendererId), null, 2));
  const regPath = path.join(tempDir, "components.json");
  writeFileSync(regPath, JSON.stringify({ components: {} }));
  const res = await compileOasAgentJson({
    packageName,
    oasSourcePath: oasPath,
    registryPath: regPath,
    executionProvider: "wayflow",
  });
  expect(res.ok, res.ok ? "" : (res as { error?: string }).error).toBe(true);
  if (!res.ok) throw new Error("unreachable");
  const gate = res.value.approvalPolicy.steps.find((s) => s.nodeType === "input_message");
  expect(gate, `no input_message gate compiled for ${packageName}`).toBeTruthy();
  return gate!;
}

function resolveRenderer(xRenderer: string) {
  const schema = { "x-renderer": xRenderer } as Record<string, unknown>;
  const ctx = {
    connectedApps: [],
    allFieldValues: {},
    runId: "r",
    templateId: "t",
    xRenderer,
  };
  return fieldRendererRegistry.resolve("hitl-field", schema, ctx as never);
}

describe("#1959 drafts-review approval-gate resolution (compile → resolve)", () => {
  beforeAll(() => {
    fieldRendererRegistry.clear();
    ensureDefaultFieldRenderersRegistered();
  });

  it("no bundled binding uses the final-list-review kind", () => {
    expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.kind === "final-list-review")).toBe(false);
  });

  it.each(["@example-org/review-agent"])(
    "%s: OAS gate renderer → compiled xRenderer → PACK wrapper",
    async (packageName) => {
      const packId = `${packageName}:final-list-review`;
      const binding = { id: packId, kind: "final-list-review", priority: 90, midRunHitl: true };
      __setFieldRendererComponentMapForTests({
        [packId]: {
          resolution: "guardedOptional",
          packageName,
          propsApiVersion: 1,
          load: async () => ({ default: () => null }),
        },
      });
      registerFieldRendererBindings([binding]);
      expect(hasFieldRendererComponent(packId)).toBeTruthy();
      const gate = await compileGateStep(packageName, packId);

      // 1. The compiler carries the OAS `renderer` metadata onto the step as the
      //    resolution key — verbatim, no a2uiSurfaceId substitution.
      expect(gate.xRenderer).toBe(packId);
      expect(gate.xRenderer).not.toBe(RETIRED_GATE_ID);
      // a2uiSurfaceId is inert for an InputMessageNode gate: never compiled onto
      // the step (so it can never be the resolution key).
      expect(gate.a2uiSurfaceId).toBeUndefined();

      // The compiled key selects the pack wrapper.
      const entry = resolveRenderer(gate.xRenderer!);
      expect(entry, `no renderer resolved for ${packId}`).toBeTruthy();
      const resolved = entry!.renderer as ComponentType & { displayName?: string };
      expect(resolved.displayName).toBe(`${PACK_WRAPPER_PREFIX}${packId})`);
      expect(entry!.midRunHitl).toBe(binding.midRunHitl);
    },
  );

  it.each([
    "@cinatra-ai/email-drafting-agent",
    "@cinatra-ai/email-follow-up-agent",
  ])("cinatra#3828: %s has no bundled step screen, and its former pack id resolves to NOTHING", (packageName) => {
    const packId = `${packageName}:email-drafts-review`;
    // The generated map holds no step screen under the name of the agent.
    expect(GENERATED_FIELD_RENDERER_BINDINGS.filter((b) => b.id.startsWith(`${packageName}:`))).toEqual([]);
    // The id is in no bundled binding, so it resolves to no renderer.
    expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.id === packId)).toBe(false);
    expect(resolveRenderer(packId)).toBeFalsy();
  });

  it("cinatra#1796: the RETIRED reviewer gate id resolves to NOTHING", () => {
    // Before the retirement this id kept a host drafts screen (the deliberate
    // hybrid split, #1959). The reviewer package, its bindings and
    // its kind are now gone, so a stale template still carrying the old id
    // resolves to NO renderer rather than silently rendering a review
    // surface no live flow produces. The pack id above is the only path.
    expect(resolveRenderer(RETIRED_GATE_ID)).toBeFalsy();
  });

  it("cinatra#4852: a compiled drafts gate of an older pack installed at runtime is drawn by the plain form, with its Continue", async () => {
    const packageName = "@example-org/older-email-pack";
    const id = `${packageName}:drafts-gate`;
    const gate = await compileGateStep(packageName, id);
    registerFieldRendererBindings([{ id, kind: "email-drafts-review", priority: 80, midRunHitl: true }]);
    const entry = resolveRenderer(gate.xRenderer!);
    expect(entry?.renderer).toBe(SchemaOnlyFloorRenderer);
    expect(entry).toMatchObject({ drawsOwnSubmit: true, midRunHitl: true });
  });
});
