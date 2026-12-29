// red-first-expect: verifyContextRecord) is not a function
// red-first-pin: refuses drifted marker references
// red-first-pin: duplicated ctx-node inline (id collision): still fail-closed on the run-token path
// red-first-pin: refuses a drifted marker even when the slot is declared
// red-first-pin: declarations alone cannot bind either sibling without a record
// A v2 proof requires a unique installed marker, even if the child declares slots.
import { createHmac } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  computeContextAttestationV2,
  evaluateContextAttestation,
  resolveContextNodeProvenance,
} from "../context-attestation";
import { findBoundChildPackageForSlot, verifyContextRecord } from "../context-route-support";

const KEY = "attest-key-under-test";
const CTX = "conv-ctx-id-1151";
const NOW_MS = 1_770_000_000_000;
const EXP_S = Math.floor(NOW_MS / 1000) + 60;
const NODE = "ctx-ideaContext-resolve_context"; // the exact #1151 repro node

function v2Header(nodeId: string): string {
  return `v2:${EXP_S}:${computeContextAttestationV2(KEY, CTX, nodeId, EXP_S)}`;
}

function evalOnTokenPath(oas: Record<string, unknown>) {
  return evaluateContextAttestation({
    key: KEY,
    contextId: CTX,
    nodeIdHeader: NODE,
    attestationHeader: v2Header(NODE),
    runOas: oas,
    slotId: "ideaContext",
    expectedKind: "resolve",
    nowMs: NOW_MS,
  });
}

const CHILDREN: Array<{ agent: string; slot: string }> = [
  { agent: "blog-idea-generator-agent", slot: "ideaContext" },
  { agent: "blog-draft-writer-agent", slot: "draftContext" },
  { agent: "blog-image-prompt-agent", slot: "imagePromptContext" },
];

/** PRE-#1194 installed grammar — mirrors blogPipelineCompiledOas() in the
 *  #1207 guard (context-attestation.test.ts): hand-carried subflow bytes,
 *  author-placed markers, ctx ApiNodes present in the installed document. */
function staleHandCarriedOas(): Record<string, unknown> {
  const apiNode = (
    agent: string,
    slot: string,
    suffix: string,
    kind: "resolve" | "finalize",
  ) => ({
    component_type: "ApiNode",
    id: `ctx-${slot}-${suffix}`,
    url:
      kind === "resolve"
        ? "{{CINATRA_BASE_URL}}/api/context-resolve"
        : "{{CINATRA_BASE_URL}}/api/context-finalize",
    metadata: { cinatra: { agent } },
  });
  const refs: Record<string, unknown> = {};
  for (const { agent, slot } of CHILDREN) {
    const ctxDefId = `${agent}__context-${slot}-subflow`;
    refs[`${agent}-subflow`] = {
      component_type: "Flow",
      id: `${agent}-subflow`,
      start_node: `${agent}-start`,
      $referenced_components: {
        [ctxDefId]: {
          component_type: "Flow",
          id: ctxDefId,
          start_node: `ctx-${slot}-start`,
          $referenced_components: {
            [`ctx-${slot}-resolve_context`]: apiNode(agent, slot, "resolve_context", "resolve"),
            [`ctx-${slot}-finalize_interactive`]: apiNode(agent, slot, "finalize_interactive", "finalize"),
            [`ctx-${slot}-finalize_autonomous`]: apiNode(agent, slot, "finalize_autonomous", "finalize"),
          },
        },
        [`${agent}__context_${slot}`]: {
          component_type: "FlowNode",
          id: `${agent}__context_${slot}`,
          subflow: { $component_ref: ctxDefId },
          metadata: {
            cinatra: { purpose: `author-placed-context-resolution-for-${slot}` },
          },
        },
      },
    };
    refs[`${slot}_flow`] = {
      component_type: "FlowNode",
      id: `${slot}_flow`,
      subflow: { $component_ref: `${agent}-subflow` },
      metadata: { cinatra: { packageName: `@cinatra-ai/${agent}` } },
    };
  }
  return {
    component_type: "Flow",
    id: "blog-pipeline-agent",
    start_node: "start",
    metadata: { cinatra: { packageName: "@cinatra-ai/blog-pipeline-agent" } },
    $referenced_components: refs,
  };
}

/** The #1151 drift: markers all still present, but each marker's
 *  `subflow.$component_ref` no longer names the def enclosing the ctx node. */
function driftMarkerRefs(oas: Record<string, unknown>): number {
  let renamed = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object" || node === null) return;
    const rec = node as Record<string, unknown>;
    const purpose = (
      rec["metadata"] as { cinatra?: { purpose?: unknown } } | undefined
    )?.cinatra?.purpose;
    if (
      typeof purpose === "string" &&
      purpose.startsWith("author-placed-context-resolution-for-")
    ) {
      const sf = rec["subflow"] as Record<string, unknown> | undefined;
      if (sf && typeof sf["$component_ref"] === "string") {
        sf["$component_ref"] = `${sf["$component_ref"]}__RENAMED_BY_STALE_BUILD`;
        renamed += 1;
      }
    }
    for (const v of Object.values(rec)) walk(v);
  };
  walk(oas);
  return renamed;
}

/** The REAL slim declarations, copied from the child agents' slimmed source
 *  specs (<agent>/cinatra/oas.json in the org — the pending re-release). */
const REAL_SLOT_DECLS: Record<string, Record<string, unknown>> = {
  ideaContext: {
    slotId: "ideaContext",
    acceptedArtifactExtensions: ["@cinatra-ai/brand-voice-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  },
  draftContext: {
    slotId: "draftContext",
    acceptedArtifactExtensions: [
      "@cinatra-ai/brand-voice-artifact",
      "@cinatra-ai/blog-idea-artifact",
    ],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  },
  imagePromptContext: {
    slotId: "imagePromptContext",
    acceptedArtifactExtensions: [
      "@cinatra-ai/brand-voice-artifact",
      "@cinatra-ai/blog-post-artifact",
    ],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  },
};

function slotDecl(slot: string): Record<string, unknown> {
  return REAL_SLOT_DECLS[slot];
}

/** POST-#1194 slim re-release of the SAME composition: each child definition
 *  carries only its contextSlots declaration; NO subflow bytes, markers, or
 *  ctx node ids exist anywhere in the installed document (the loader injects
 *  them at mount). Each child is LOADER-INJECTABLE per the injector's
 *  validation in docker/wayflow/context_subflow_injection.py — nodes +
 *  control_flow_connections + an outgoing start edge + an executable
 *  consumer declaring the `contextSlotBindings` input (mirrors the pytest
 *  `_slim_spec` fixture) — so this fixture is a build the loader would
 *  actually mount, not just a shape the verifier happens to accept.
 *  Cross-validated against the REAL injector: `inject_context_subflows`
 *  accepts this exact document and injects all three slots with the correct
 *  owner packages (report: definition `<agent>-subflow`, packageName
 *  `@cinatra-ai/<agent>`, templateVersion 1 for each child). */
export function slimReleaseOas(): Record<string, unknown> {
  const refs: Record<string, unknown> = {
    start: {
      component_type: "StartNode",
      id: "start",
      inputs: [{ title: "brief", type: "string" }],
    },
    end: {
      component_type: "EndNode",
      id: "end",
      inputs: [{ title: "result", type: "string" }],
      outputs: [{ title: "result", type: "string" }],
    },
  };
  for (const { agent, slot } of CHILDREN) {
    refs[`${agent}-subflow`] = {
      component_type: "Flow",
      id: `${agent}-subflow`,
      inputs: [{ title: "brief", type: "string" }],
      outputs: [{ title: "result", type: "string" }],
      start_node: { $component_ref: `${agent}-start` },
      nodes: [
        { $component_ref: `${agent}-start` },
        { $component_ref: `${agent}-work` },
        { $component_ref: `${agent}-end` },
      ],
      control_flow_connections: [
        {
          component_type: "ControlFlowEdge",
          name: `${agent}-start_to_work`,
          from_node: { $component_ref: `${agent}-start` },
          to_node: { $component_ref: `${agent}-work` },
        },
        {
          component_type: "ControlFlowEdge",
          name: `${agent}-work_to_end`,
          from_node: { $component_ref: `${agent}-work` },
          to_node: { $component_ref: `${agent}-end` },
        },
      ],
      data_flow_connections: [
        {
          component_type: "DataFlowEdge",
          name: `${agent}-start_brief_to_work`,
          source_node: { $component_ref: `${agent}-start` },
          source_output: "brief",
          destination_node: { $component_ref: `${agent}-work` },
          destination_input: "brief",
        },
      ],
      metadata: { cinatra: { contextSlots: [slotDecl(slot)] } },
      $referenced_components: {
        [`${agent}-start`]: {
          component_type: "StartNode",
          id: `${agent}-start`,
          inputs: [{ title: "brief", type: "string" }],
        },
        // The slot's CONSUMER: a single-slot definition, so the bare
        // `contextSlotBindings` input is the injector's wiring target.
        [`${agent}-work`]: {
          component_type: "ApiNode",
          id: `${agent}-work`,
          url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
          http_method: "POST",
          data: { user: "brief: {{ brief }} ctx: {{ contextSlotBindings }}" },
          inputs: [
            { title: "brief", type: "string" },
            { title: "contextSlotBindings", type: "array" },
          ],
          outputs: [{ title: "result", type: "string" }],
        },
        [`${agent}-end`]: {
          component_type: "EndNode",
          id: `${agent}-end`,
          inputs: [{ title: "result", type: "string" }],
          outputs: [{ title: "result", type: "string" }],
        },
      },
    };
    refs[`${slot}_flow`] = {
      component_type: "FlowNode",
      id: `${slot}_flow`,
      subflow: { $component_ref: `${agent}-subflow` },
      metadata: { cinatra: { packageName: `@cinatra-ai/${agent}` } },
    };
  }
  const chain = ["start", ...CHILDREN.map((c) => `${c.slot}_flow`), "end"];
  return {
    component_type: "Flow",
    id: "blog-pipeline-agent",
    metadata: { cinatra: { packageName: "@cinatra-ai/blog-pipeline-agent" } },
    inputs: [{ title: "brief", type: "string" }],
    outputs: [{ title: "result", type: "string" }],
    start_node: { $component_ref: "start" },
    nodes: chain.map((id) => ({ $component_ref: id })),
    control_flow_connections: chain.slice(0, -1).map((from, i) => ({
      component_type: "ControlFlowEdge",
      name: `${from}_to_${chain[i + 1]}`,
      from_node: { $component_ref: from },
      to_node: { $component_ref: chain[i + 1] },
    })),
    $referenced_components: refs,
  };
}

describe("cinatra#1151 — stale installed markers", () => {
  it("refuses drifted marker references", () => {
    const oas = staleHandCarriedOas();
    expect(driftMarkerRefs(oas)).toBe(3);
    expect(resolveContextNodeProvenance(oas, NODE)).toBeNull();
    const res = evalOnTokenPath(oas);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("attestation_node_unrecognized");
  });

  it("duplicated ctx-node inline (id collision): still fail-closed on the run-token path", () => {
    const oas = staleHandCarriedOas();
    const refs = oas["$referenced_components"] as Record<string, unknown>;
    const child = refs["blog-idea-generator-agent-subflow"] as Record<string, unknown>;
    const childRefs = child["$referenced_components"] as Record<string, unknown>;
    const dupDef = JSON.parse(
      JSON.stringify(childRefs["blog-idea-generator-agent__context-ideaContext-subflow"]),
    ) as Record<string, unknown>;
    dupDef["id"] = "some-other-agent__context-ideaContext-subflow";
    refs["duplicate-inline-subflow"] = {
      component_type: "Flow",
      id: "duplicate-inline-subflow",
      start_node: "dup-start",
      $referenced_components: {
        "some-other-agent__context-ideaContext-subflow": dupDef,
      },
    };
    expect(resolveContextNodeProvenance(oas, NODE)).toBeNull();
    const res = evalOnTokenPath(oas);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("attestation_node_unrecognized");
  });

  it("refuses a drifted marker even when the slot is declared", () => {
    const oas = staleHandCarriedOas();
    driftMarkerRefs(oas);
    const refs = oas["$referenced_components"] as Record<string, unknown>;
    const child = refs["blog-idea-generator-agent-subflow"] as Record<string, unknown>;
    child["metadata"] = { cinatra: { contextSlots: [slotDecl("ideaContext")] } };
    expect(resolveContextNodeProvenance(oas, NODE)).toBeNull();
    const res = evalOnTokenPath(oas);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("attestation_node_unrecognized");
  });

  it("declarations alone cannot bind either sibling without a record", () => {
    const oas = slimReleaseOas();
    expect(resolveContextNodeProvenance(oas, NODE)).toBeNull();
    const res = evalOnTokenPath(oas);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("attestation_node_unrecognized");
    for (const [slot, owner] of [
      ["ideaContext", "@cinatra-ai/blog-idea-generator-agent"],
      ["draftContext", "@cinatra-ai/blog-draft-writer-agent"],
    ]) {
      expect(findBoundChildPackageForSlot(oas, slot), owner).toBeNull();
    }
  });

  // Catches: a release that carries declarations only and is refused although its calls are signed.
  // The record is signed here; the loader's own signing is checked against the shared fixture.
  it("the same release binds every child with a signed record", () => {
    for (const { agent, slot } of CHILDREN) {
      const packageName = `@cinatra-ai/${agent}`;
      const node = `ctx-${slot}-resolve_context`;
      const record = Buffer.from(
        JSON.stringify({ packageName, slotId: slot, slots: [slotDecl(slot)] }),
      ).toString("base64url");
      const signature = createHmac("sha256", KEY)
        .update(["v3", CTX, node, EXP_S, record].join("\n"))
        .digest("hex");
      const call = {
        key: KEY, contextId: CTX, nodeIdHeader: node, record, packageName, slotId: slot,
        attestationHeader: `v3:${EXP_S}:${signature}`, expectedKind: "resolve" as const, nowMs: NOW_MS,
      };
      expect(verifyContextRecord(call), slot).toMatchObject({ ok: true, slots: [{ slotId: slot, maxItems: 5 }] });
      expect(verifyContextRecord({ ...call, packageName: "@example-org/other-agent" }), slot)
        .toMatchObject({ ok: false, code: "package_mismatch" });
    }
  });
});
