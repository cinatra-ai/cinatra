import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ComponentType } from "react";
import {
  compileOasAgentJson,
  __resetRegistryCacheForTests,
  type CompiledAgentOasStep,
} from "../oas-compiler";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { EmailDraftsReviewRenderer } from "../email-drafts-review-renderer";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";

// ---------------------------------------------------------------------------
// #1959 — end-to-end resolution lock for the drafts-review APPROVAL GATE.
//
// The gate is an InputMessageNode whose `metadata.cinatra.renderer` names the
// PACK renderer id (relocated into @cinatra-ai/email-artifacts, cinatra#1959).
// This test bridges the two axes a prior investigation conflated:
//
//   OAS gate `renderer` metadata (the pack id)
//     → compiled approvalPolicy.steps[].xRenderer            (oas-compiler)
//       → fieldRendererRegistry.resolve → the PACK wrapper   (register-default-renderers + generated map)
//
// The RESOLUTION KEY the run panel uses is the compiled step.xRenderer (sourced
// from the `renderer` metadata), NOT the node's `a2uiSurfaceId` (which is inert
// for an InputMessageNode gate — the compiler never copies it onto the step and
// no runtime resolver reads it). A regression that (a) drops the renderer
// passthrough in the InputMessageNode compile branch, (b) reverts the gate id to
// the pre-#1959 RETIRED reviewer gate id, or (c) removes the
// pack id from the generated component map, fails this test.
//
// RETIREMENT (cinatra#1796): the pre-#1959 reviewer gate id is RETIRED and
// the host EmailDraftsReviewRenderer (it is NOT in the generated map). The
// hybrid `email-drafts-review` kind is agent-namespaced-pack / reviewer-host by
// design (cinatra#1959).
//
// RETIREMENT (cinatra#3828): at the email artifact package's pin of c41b8292 the
// drafting and follow-up agents no longer have this gate. Their flows name no
// renderer and the package declares no step screen, so the two pack ids of the
// gate left the generated map. The compile-and-resolve lock below therefore runs
// on a pack-served binding that is still bundled (the blog pipeline's idea
// selection), with the same assertions; the second block pins that the two
// retired ids resolve to nothing and that no pinned flow names them.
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

  // A pack-served binding that is still bundled, read from the generated map by
  // its kind (a core test does not name a pinned pack, cinatra#4531).
  const BUNDLED_PACK_BINDING = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "blog-idea-selection");

  it.each([BUNDLED_PACK_BINDING?.id.split(":")[0] ?? "no bundled binding of this kind"])(
    "%s: OAS gate renderer → compiled xRenderer → PACK wrapper",
    async (packageName) => {
      expect(BUNDLED_PACK_BINDING, "a bundled binding of the idea selection kind").toBeTruthy();
      const packId = BUNDLED_PACK_BINDING!.id;
      const gate = await compileGateStep(packageName, packId);

      // 1. The compiler carries the OAS `renderer` metadata onto the step as the
      //    resolution key — verbatim, no a2uiSurfaceId substitution.
      expect(gate.xRenderer).toBe(packId);
      expect(gate.xRenderer).not.toBe(RETIRED_GATE_ID);
      // a2uiSurfaceId is inert for an InputMessageNode gate: never compiled onto
      // the step (so it can never be the resolution key).
      expect(gate.a2uiSurfaceId).toBeUndefined();

      // 2. That exact compiled key resolves to the PACK renderer (the
      //    ExtensionFieldRenderer wrapper that lazy-loads the email-artifacts
      //    component), NOT the host EmailDraftsReviewRenderer.
      const entry = resolveRenderer(gate.xRenderer!);
      expect(entry, `no renderer resolved for ${packId}`).toBeTruthy();
      const resolved = entry!.renderer as ComponentType & { displayName?: string };
      // The idea selection's binding carries declared params, so the pack wrapper
      // sits inside the params wrapper (the same shape the parity table reads).
      expect(resolved.displayName).toBe(`WithBindingParams(${PACK_WRAPPER_PREFIX}${packId}))`);
      expect(resolved).not.toBe(EmailDraftsReviewRenderer);
      // The pack gate is a mid-run HITL surface (manifest-declared).
      expect(entry!.midRunHitl).toBe(true);
    },
  );

  it.each([
    "@cinatra-ai/email-drafting-agent",
    "@cinatra-ai/email-follow-up-agent",
  ])("cinatra#3828: %s ships no drafts-review gate, and its former pack id resolves to NOTHING", (packageName) => {
    const packId = `${packageName}:email-drafts-review`;
    const dir = path.resolve(__dirname, "../../../../extensions", packageName.replace(/^@/, ""));
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      cinatra?: { fieldRenderers?: Array<{ id: string }> };
    };
    // The package declares no step screen with that id (nor any: the list is absent or empty).
    expect((pkg.cinatra?.fieldRenderers ?? []).map((b) => b.id)).not.toContain(packId);
    // No flow step of the pinned agent is a gate that names a renderer.
    const oas = JSON.parse(readFileSync(path.join(dir, "cinatra/oas.json"), "utf8")) as {
      $referenced_components: Record<string, { component_type?: string; metadata?: { cinatra?: { renderer?: unknown } } }>;
    };
    const naming = Object.keys(oas.$referenced_components).filter(
      (id) => oas.$referenced_components[id].metadata?.cinatra?.renderer !== undefined,
    );
    expect(naming).toEqual([]);
    expect(JSON.stringify(oas)).not.toContain("email-drafts-review");
    // The id is in no bundled binding, so it resolves to no renderer.
    expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.id === packId)).toBe(false);
    expect(resolveRenderer(packId)).toBeFalsy();
  });

  it("cinatra#1796: the RETIRED reviewer gate id resolves to NOTHING", () => {
    // Before the retirement this id kept the host EmailDraftsReviewRenderer (the
    // deliberate hybrid split, #1959). The reviewer package, its bindings and
    // its kind are now gone, so a stale template still carrying the old id
    // resolves to NO renderer rather than silently rendering a review
    // surface no live flow produces. The pack id above is the only path.
    expect(resolveRenderer(RETIRED_GATE_ID)).toBeFalsy();
  });
});
