// red-first-pin: refuses a declaration without a record even with an unrelated marker
// red-first-pin: a marker that no package-named node refers to binds no child package
// red-first-pin: legacy marker join is unchanged for compiled parents
import { describe, it, expect } from "vitest";
import {
  parseInjectedContextNodeId,
  resolveContextNodeProvenance,
} from "../context-attestation";
import { findBoundChildPackageForSlot } from "../context-route-support";

function slotDecl(slotId: string): Record<string, unknown> {
  return {
    slotId,
    acceptedArtifactExtensions: ["@cinatra-ai/brand-voice-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
  };
}

/** A slim COMPOSED parent: the inlined child definition carries the child's
 *  contextSlots declaration (slim composition contract) and NO subflow
 *  bytes; the referencing FlowNode carries the child package identity —
 *  exactly the compiled shape minus the injected machinery. */
function slimParentOas(
  overrides: {
    childSlots?: unknown;
    extraRefs?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const childSlots = overrides.childSlots ?? [slotDecl("ideaContext")];
  const refs: Record<string, unknown> = {
    start: { component_type: "StartNode", id: "start" },
    "child-agent-subflow": {
      component_type: "Flow",
      id: "child-agent-subflow",
      start_node: { $component_ref: "child__start" },
      nodes: [],
      metadata: { cinatra: { contextSlots: childSlots } },
      $referenced_components: {
        child__start: { component_type: "StartNode", id: "child__start" },
      },
    },
    child_flow: {
      component_type: "FlowNode",
      id: "child_flow",
      subflow: { $component_ref: "child-agent-subflow" },
      metadata: { cinatra: { packageName: "@cinatra-ai/child-agent" } },
    },
    ...(overrides.extraRefs ?? {}),
  };
  return {
    component_type: "Flow",
    id: "parent-root",
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "child_flow" }],
    metadata: { cinatra: { packageName: "@cinatra-ai/parent-agent" } },
    $referenced_components: refs,
  };
}

/** Legacy marker structure for a slot (the hand-carried format). */
function legacyMarkerRefs(slot: string): Record<string, unknown> {
  return {
    [`legacy-${slot}__context-${slot}-subflow`]: {
      component_type: "Flow",
      id: `legacy-${slot}__context-${slot}-subflow`,
      start_node: `ctx-${slot}-start`,
      $referenced_components: {
        [`ctx-${slot}-resolve_context`]: {
          component_type: "ApiNode",
          id: `ctx-${slot}-resolve_context`,
          url: "{{CINATRA_BASE_URL}}/api/context-resolve",
        },
      },
    },
    [`legacy-${slot}__context_${slot}`]: {
      component_type: "FlowNode",
      id: `legacy-${slot}__context_${slot}`,
      subflow: { $component_ref: `legacy-${slot}__context-${slot}-subflow` },
      metadata: {
        cinatra: { purpose: `author-placed-context-resolution-for-${slot}` },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Grammar parse.
// ---------------------------------------------------------------------------

describe("parseInjectedContextNodeId", () => {
  it("parses the three injected ApiNode kinds", () => {
    expect(parseInjectedContextNodeId("ctx-ideaContext-resolve_context")).toEqual(
      { slotId: "ideaContext", kind: "resolve" },
    );
    expect(
      parseInjectedContextNodeId("ctx-ideaContext-finalize_interactive"),
    ).toEqual({ slotId: "ideaContext", kind: "finalize" });
    expect(
      parseInjectedContextNodeId("ctx-ideaContext-finalize_autonomous"),
    ).toEqual({ slotId: "ideaContext", kind: "finalize" });
  });

  it("keeps hyphenated slot ids intact (suffix match)", () => {
    expect(
      parseInjectedContextNodeId("ctx-a-b-c-resolve_context"),
    ).toEqual({ slotId: "a-b-c", kind: "resolve" });
  });

  it("rejects non-context node kinds and malformed ids", () => {
    for (const bad of [
      "ctx-slot-start",
      "ctx-slot-select_mode",
      "ctx-slot-emit_context_payload",
      "ctx-slot-context_select_gate",
      "ctx-slot-end",
      "ctx--resolve_context",
      "context_slot",
      "resolve_context",
      "",
    ]) {
      expect(parseInjectedContextNodeId(bad)).toBeNull();
    }
  });
});

describe("installed marker provenance", () => {
  const NODE = "ctx-ideaContext-resolve_context";

  it("refuses a declaration without a record even with an unrelated marker", () => {
    const withAuthorMarker = slimParentOas({
      extraRefs: legacyMarkerRefs("otherThing"),
    });
    expect(resolveContextNodeProvenance(withAuthorMarker, NODE)).toBeNull();
    const withSameSlotMarker = slimParentOas({
      extraRefs: {
        stray_marker: {
          component_type: "FlowNode",
          id: "stray_marker",
          metadata: {
            cinatra: {
              purpose: "loader-injected-context-resolution-for-ideaContext",
            },
          },
        },
      },
    });
    expect(
      resolveContextNodeProvenance(withSameSlotMarker, NODE),
    ).toBeNull();
  });

  it("legacy marker anchor still wins and is unchanged when bytes carry the node", () => {
    const oas = slimParentOas({
      childSlots: [],
      extraRefs: legacyMarkerRefs("legacySlot"),
    });
    expect(
      resolveContextNodeProvenance(oas, "ctx-legacySlot-resolve_context"),
    ).toEqual({ slotId: "legacySlot", kind: "resolve" });
  });

  it("a marker that no package-named node refers to binds no child package", () => {
    // A marker for the slot, but no node with a package name refers to the
    // definition that holds it.
    const oas = slimParentOas({
      extraRefs: {
        stray_marker: {
          component_type: "FlowNode",
          id: "stray_marker",
          metadata: {
            cinatra: {
              purpose: "author-placed-context-resolution-for-ideaContext",
            },
          },
        },
      },
    });
    expect(findBoundChildPackageForSlot(oas, "ideaContext")).toBeNull();
  });

  it("legacy marker join is unchanged for compiled parents", () => {
    const oas = slimParentOas({ childSlots: [] }) as Record<string, unknown>;
    const refs = oas["$referenced_components"] as Record<string, unknown>;
    // Reuse the real compiled topology: marker INSIDE the child def, package
    // on the referencing FlowNode.
    refs["legacy-child-subflow"] = {
      component_type: "Flow",
      id: "legacy-child-subflow",
      start_node: { $component_ref: "lc__start" },
      nodes: [],
      $referenced_components: {
        lc__start: { component_type: "StartNode", id: "lc__start" },
        lc__marker: {
          component_type: "FlowNode",
          id: "lc__marker",
          subflow: { $component_ref: "lc__ctx-subflow" },
          metadata: {
            cinatra: {
              purpose: "author-placed-context-resolution-for-legacySlot",
            },
          },
        },
      },
    };
    refs["legacy_flow"] = {
      component_type: "FlowNode",
      id: "legacy_flow",
      subflow: { $component_ref: "legacy-child-subflow" },
      metadata: { cinatra: { packageName: "@cinatra-ai/legacy-child" } },
    };
    expect(findBoundChildPackageForSlot(oas, "legacySlot")).toBe(
      "@cinatra-ai/legacy-child",
    );
  });
});
