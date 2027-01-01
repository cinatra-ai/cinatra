/**
 * How `email-outreach-agent` gets the offering context.
 *
 * The outreach takes the drafting agent's copy as it is: the embedded drafting
 * flow declares the `offeringContext` slot and places no context step, and the
 * runtime loader injects one into it at mount, for the drafting agent. So the
 * outreach's root flow declares no slot and places no context step of its own,
 * and nothing hands the draft bindings past the injected step.
 *
 * The dependency on `@cinatra-ai/context-selection-agent` is read through
 * `parseManifestDependencyEdges`, the reader every install path uses
 * (cinatra#2455), not through the legacy `agentDependencies` map.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseManifestDependencyEdges } from "../manifest-dependencies";

const EXT_ROOT = join(__dirname, "..", "..", "..", "..", "extensions", "cinatra-ai", "email-outreach-agent");
const oas = JSON.parse(readFileSync(join(EXT_ROOT, "cinatra", "oas.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(EXT_ROOT, "package.json"), "utf8"));

type Node = { "$component_ref"?: string };
type Component = Record<string, unknown> & {
  component_type?: string;
  subflow?: Node;
  inputs?: Array<{ title: string }>;
  nodes?: Node[];
  data_flow_connections?: DataEdge[];
  metadata?: { cinatra?: { contextSlots?: Array<{ slotId: string }> } };
  $referenced_components?: Record<string, Component>;
};
type DataEdge = {
  source_node?: Node;
  source_output?: string;
  destination_node?: Node;
  destination_input?: string;
};

const refs = oas["$referenced_components"] as Record<string, Component>;
const dfc = oas.data_flow_connections as DataEdge[];
const drafting = refs["email-drafting-subflow"];
const draftingRefs = drafting.$referenced_components ?? {};

const CONTEXT_SELECTION_AGENT = "@cinatra-ai/context-selection-agent";

describe("email-outreach-agent context resolution", () => {
  it("declares the dependency in the package manifest (NOT in root OAS metadata)", () => {
    const edge = parseManifestDependencyEdges(pkg).edges.find(
      (e) => e.packageName === CONTEXT_SELECTION_AGENT,
    );
    expect(edge, `must declare a ${CONTEXT_SELECTION_AGENT} dependency edge`).toBeTruthy();
    // Install-blocking, not merely present.
    expect(edge!.edgeType).toBe("runtime");
    expect(edge!.requirement).toBe("required");
    expect(oas.metadata?.cinatra?.agentDependencies).toBeUndefined();
  });

  it("declares the offeringContext slot on the embedded drafting flow, which places no context step", () => {
    expect(refs["drafts_flow"].subflow?.["$component_ref"]).toBe("email-drafting-subflow");
    expect(drafting.metadata?.cinatra?.contextSlots?.map((s) => s.slotId)).toEqual(["offeringContext"]);
    expect(Object.values(draftingRefs).filter((c) => c.component_type === "FlowNode")).toEqual([]);
  });

  it("has one drafting step that takes the bindings of the injected context step", () => {
    const takers = Object.keys(draftingRefs).filter((id) =>
      (draftingRefs[id].inputs ?? []).some((i) => i.title === "contextSlotBindings"),
    );
    expect(takers).toEqual(["email-drafting-agent__draft"]);
    expect(drafting.nodes?.map((n) => n["$component_ref"])).toContain("email-drafting-agent__draft");
    // The loader refuses to feed an input that an edge already feeds.
    const fed = (drafting.data_flow_connections ?? []).filter(
      (e) => e.destination_input === "contextSlotBindings",
    );
    expect(fed).toEqual([]);
  });

  it("declares no slot and places no context step on the root flow", () => {
    expect(oas.metadata?.cinatra?.contextSlots).toBeUndefined();
    expect(Object.keys(refs).filter((id) => id.includes("offeringContext"))).toEqual([]);
  });

  it("NO top-level start.contextSlotBindings → drafts_flow bypass remains", () => {
    const bypass = dfc.find(
      (e) =>
        e.source_node?.["$component_ref"] === "start"
        && e.source_output === "contextSlotBindings"
        && e.destination_node?.["$component_ref"] === "drafts_flow"
        && e.destination_input === "contextSlotBindings",
    );
    expect(bypass).toBeFalsy();
  });

  it("declares zero skillIds anywhere in the OAS (owner law)", () => {
    const s = JSON.stringify(oas);
    expect(s).not.toContain("skillIds");
    expect(s).not.toContain("skill_ids");
  });
});
