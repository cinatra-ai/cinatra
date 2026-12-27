import { describe, it, expect } from "vitest";
import { findBoundChildPackageForSlot } from "../context-route-support";

function orchestratorOas(): Record<string, unknown> {
  return {
    component_type: "Flow",
    id: "orchestrator-root",
    start_node: "start",
    metadata: {
      cinatra: { packageName: "@example/orchestrator", type: "flow" },
    },
    $referenced_components: {
      "child-a-subflow": {
        component_type: "Flow",
        id: "child-a-subflow",
        start_node: "a-start",
        $referenced_components: {
          "child-a__context-slotA-subflow": { component_type: "Flow" },
          "child-a__context_slotA": {
            component_type: "FlowNode",
            id: "child-a__context_slotA",
            subflow: { $component_ref: "child-a__context-slotA-subflow" },
            metadata: {
              cinatra: { purpose: "author-placed-context-resolution-for-slotA" },
            },
          },
        },
      },
      "child-b-subflow": {
        component_type: "Flow",
        id: "child-b-subflow",
        start_node: "b-start",
        $referenced_components: {
          "child-b__context-slotB-subflow": { component_type: "Flow" },
          "child-b__context_slotB": {
            component_type: "FlowNode",
            id: "child-b__context_slotB",
            subflow: { $component_ref: "child-b__context-slotB-subflow" },
            metadata: {
              cinatra: { purpose: "loader-injected-context-resolution-for-slotB" },
            },
          },
        },
      },
      a_flow: {
        component_type: "FlowNode",
        id: "a_flow",
        subflow: { $component_ref: "child-a-subflow" },
        metadata: { cinatra: { packageName: "@example/child-a" } },
      },
      b_flow: {
        component_type: "FlowNode",
        id: "b_flow",
        subflow: { $component_ref: "child-b-subflow" },
        metadata: { cinatra: { packageName: "@example/child-b" } },
      },
    },
  };
}

describe("findBoundChildPackageForSlot", () => {
  it("resolves each slot to exactly the composing child that owns it", () => {
    const oas = orchestratorOas();
    expect(findBoundChildPackageForSlot(oas, "slotA")).toBe("@example/child-a");
    expect(findBoundChildPackageForSlot(oas, "slotB")).toBe("@example/child-b");
  });

  // red-first-pin: binds slotA only to child-a
  it("binds slotA only to child-a", () => {
    const oas = orchestratorOas();
    const owner = findBoundChildPackageForSlot(oas, "slotA");
    expect(owner).toBe("@example/child-a");
    expect(owner).not.toBe("@example/child-b");
  });

  it("rejects two child markers for one slot across marker families", () => {
    const oas = JSON.stringify(orchestratorOas()).replace("-for-slotB", "-for-slotA");
    expect(findBoundChildPackageForSlot(JSON.parse(oas), "slotA")).toBeNull();
  });

  // red-first-pin: keeps the owner when two steps start the same child
  it("keeps the owner when two steps start the same child", () => {
    const oas = orchestratorOas();
    const refs = oas.$referenced_components as Record<string, unknown>;
    refs.again = { ...(refs.a_flow as object), id: "again" };
    expect(findBoundChildPackageForSlot(oas, "slotA")).toBe("@example/child-a");
  });

  it("returns null for a slot the workflow does not bind (fail closed)", () => {
    expect(findBoundChildPackageForSlot(orchestratorOas(), "unknownSlot")).toBeNull();
  });

  it("returns null when a marker sits in the root flow with no package-named referencer", () => {
    const oas = orchestratorOas();
    (oas["$referenced_components"] as Record<string, unknown>)["rogue"] = {
      component_type: "FlowNode",
      id: "orchestrator__context_rootSlot",
      metadata: {
        cinatra: { purpose: "author-placed-context-resolution-for-rootSlot" },
      },
    };
    expect(findBoundChildPackageForSlot(oas, "rootSlot")).toBeNull();
  });

  it("returns null when two DIFFERENT packages bind the same slot (ambiguity fails closed)", () => {
    const oas = orchestratorOas();
    const refs = oas["$referenced_components"] as Record<string, unknown>;
    // a second referencer of child-a's subflow claiming a different package
    refs["evil_flow"] = {
      component_type: "FlowNode",
      id: "evil_flow",
      subflow: { $component_ref: "child-a-subflow" },
      metadata: { cinatra: { packageName: "@example/child-evil" } },
    };
    expect(findBoundChildPackageForSlot(oas, "slotA")).toBeNull();
  });
});
