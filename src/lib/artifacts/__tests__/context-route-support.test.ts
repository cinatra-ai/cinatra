import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveContextNodeProvenance } from "../context-attestation";
import { describe, it, expect } from "vitest";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import {
  findBoundChildPackageForSlot,
  normalizeProjectId,
  readContextSlotsOfRunFlow,
  buildSlotMeta,
  computeAutonomousSelectedRefs,
  computeRouteSelectedRefs,
  refTripleKey,
  canonicalizeTriples,
  computeSelectionKey,
  parseUserResponseEnvelope,
  revalidateSelectedRefs,
  buildSelectionRows,
  ContextRouteError,
  type ContextCandidate,
} from "../context-route-support";

function cand(
  id: string,
  scope: ContextCandidate["sourceScope"] = "user",
  ext = "@cinatra-ai/marketing-icp-artifact",
): ContextCandidate {
  return {
    artifactId: `art-${id}`,
    representationRevisionId: `rev-${id}`,
    semanticAssertionId: `sa-${id}`,
    extension: ext,
    sourceScope: scope,
    ownerId: `owner-${id}`,
  };
}

function slot(over: Partial<AgentContextSlot> = {}): AgentContextSlot {
  return {
    slotId: "offeringContext",
    acceptedArtifactExtensions: ["@cinatra-ai/marketing-icp-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
    readableOnly: true,
    ...over,
  };
}

// red-first-expect: readContextSlotsOfRunFlow) is not a function
describe("readContextSlotsOfRunFlow", () => {
  const runPackageName = "@example-org/parent-agent";
  const slotPackageName = "@example-org/child-agent";
  const names = { runPackageName, slotPackageName, slotId: "one" };
  const definition = (id: string) => ({
    id, nodes: [], metadata: { cinatra: { contextSlots: [slot({ slotId: id })] } },
  });
  const caller = (id: string, packageName = slotPackageName) => ({
    subflow: { $component_ref: id }, metadata: { cinatra: { packageName } },
  });
  const flow = { ...definition("root"), nodes: [caller("one"), definition("one")] };

  it("reads only root slots for the run package", () => {
    expect(readContextSlotsOfRunFlow(flow, { runPackageName, slotPackageName: runPackageName, slotId: "root" }))
      .toEqual([slot({ slotId: "root" })]);
  });

  it("reads the nested owner's slots", () => {
    expect(readContextSlotsOfRunFlow(flow, names)).toEqual([slot({ slotId: "one" })]);
  });

  const inlineCaller = (packageName = slotPackageName) => ({
    ...caller("one", packageName), subflow: definition("one"),
  });

  it("reads slots from a flow held in place by its owner", () => {
    expect(readContextSlotsOfRunFlow({ ...flow, nodes: [inlineCaller()] }, names))
      .toEqual([slot({ slotId: "one" })]);
  });

  it("excludes inline flows with the same id and different owners", () => {
    const nodes = [inlineCaller(), inlineCaller("@example-org/other-agent")];
    expect(readContextSlotsOfRunFlow({ ...flow, nodes }, names)).toEqual([]);
  });

  it("reads only the declaring flow of a package with two definitions", () => {
    const nodes = [...flow.nodes, definition("two"), caller("two")];
    expect(readContextSlotsOfRunFlow({ ...flow, nodes }, names))
      .toEqual([slot({ slotId: "one" })]);
  });

  it("leaves out a supplied slot unless its flow has its own context step", () => {
    const supplied = (nodes: unknown[]) => {
      const child = definition("one");
      const cinatra = { ...child.metadata.cinatra, packageName: slotPackageName };
      const line = { parentSlotId: "root", childPackage: slotPackageName, childSlotId: "one" };
      const root = definition("root");
      return {
        ...root,
        metadata: { cinatra: { ...root.metadata.cinatra, parentSatisfiedContextSlots: [line] } },
        nodes: [caller("one"), { ...child, metadata: { cinatra }, nodes }],
      };
    };
    expect(readContextSlotsOfRunFlow(supplied([]), names)).toEqual([]);
    const ownStep = { metadata: { cinatra: { purpose: "author-placed-context-resolution-for-one" } } };
    expect(readContextSlotsOfRunFlow(supplied([ownStep]), names)).toEqual([slot({ slotId: "one" })]);
  });

  it("keeps a supplied slot when the child flow itself carries the step", () => {
    const child = definition("one");
    const cinatra = {
      ...child.metadata.cinatra,
      packageName: slotPackageName,
      purpose: "author-placed-context-resolution-for-one",
    };
    const line = { parentSlotId: "root", childPackage: slotPackageName, childSlotId: "one" };
    const supplied = {
      ...flow,
      metadata: { cinatra: { ...flow.metadata.cinatra, parentSatisfiedContextSlots: [line] } },
      nodes: [caller("one"), { ...child, metadata: { cinatra } }],
    };
    expect(readContextSlotsOfRunFlow(supplied, names)).toEqual([slot({ slotId: "one" })]);
  });

  it("excludes a definition referenced by two packages", () => {
    const nodes = [...flow.nodes, caller("one", "@example-org/other-agent")];
    expect(readContextSlotsOfRunFlow({ ...flow, nodes }, names)).toEqual([]);
  });

  it("excludes another package's definition", () => {
    expect(readContextSlotsOfRunFlow(flow, { ...names, slotPackageName: "@example-org/other-agent" }))
      .toEqual([]);
  });
});

type SlotOwner = { slotId: string; packageName: string };
type OwnerCase = {
  name: string;
  flow: Record<string, unknown>;
  runPackageName: string;
  expected: {
    loader: { asks: SlotOwner[] } | { refused: string };
    server: SlotOwner[];
    carries?: SlotOwner[];
  };
};

// red-first-expect: readContextSlotsOfRunFlow) is not a function
describe("context owner parity", () => {
  const fixture = path.resolve(__dirname, "../../../../docker/wayflow/tests/fixtures/context_owner_parity.json");
  const cases = JSON.parse(readFileSync(fixture, "utf8")) as OwnerCase[];

  it.each(cases)("$name", ({ flow, runPackageName, expected }) => {
    const ids = new Set<string>();
    function collect(value: unknown) {
      if (!value || typeof value !== "object") return;
      if ("contextSlots" in value && Array.isArray(value.contextSlots)) {
        for (const slot of value.contextSlots) ids.add(slot.slotId);
      }
      for (const child of Object.values(value)) collect(child);
    }
    collect(flow);

    const slots = (slotPackageName: string, slotId: string) =>
      readContextSlotsOfRunFlow(flow, { runPackageName, slotPackageName, slotId });
    const served: SlotOwner[] = [];
    for (const slotId of ids) {
      const packageName = findBoundChildPackageForSlot(flow, slotId, { allowDeclarationBinding: true });
      if (slots(runPackageName, slotId).some((slot) => slot.slotId === slotId)) {
        expect(packageName).toBeNull();
        served.push({ slotId, packageName: runPackageName });
      }
      const anchored = ["resolve_context", "finalize_interactive", "finalize_autonomous"].every(
        (suffix) => resolveContextNodeProvenance(flow, `ctx-${slotId}-${suffix}`, {
          allowDeclarationAnchor: true,
        })?.slotId === slotId,
      );
      if (anchored && packageName && slots(packageName, slotId).some((slot) => slot.slotId === slotId)) {
        served.push({ slotId, packageName });
      }
    }
    expect(served).toEqual(expected.server);
    for (const { packageName, slotId } of expected.carries ?? []) {
      expect(findBoundChildPackageForSlot(flow, slotId, { allowDeclarationBinding: true }))
        .toBe(packageName);
      expect(slots(packageName, slotId)).toContainEqual(expect.objectContaining({ slotId }));
    }
    for (const { packageName, slotId } of served) {
      for (const slot of slots(packageName, slotId)) {
        expect(expected.server).toContainEqual({ packageName, slotId: slot.slotId });
      }
    }
  });

  it("serves exactly the questions the loader mounts", () => {
    for (const { name, expected: { loader, server } } of cases) {
      if ("asks" in loader) expect(loader.asks, name).toEqual(server);
    }
  });
});

describe("normalizeProjectId", () => {
  it("maps empty / whitespace / non-string to undefined; preserves a real id", () => {
    expect(normalizeProjectId("")).toBeUndefined();
    expect(normalizeProjectId("   ")).toBeUndefined();
    expect(normalizeProjectId(undefined)).toBeUndefined();
    expect(normalizeProjectId(42)).toBeUndefined();
    expect(normalizeProjectId("proj-1")).toBe("proj-1");
  });
});

describe("buildSlotMeta", () => {
  it("OMITS maxItems when unbounded (never emits 0)", () => {
    const m = buildSlotMeta(slot({ maxItems: undefined }));
    expect("maxItems" in m).toBe(false);
    expect(m.minItems).toBe(0);
    expect(m.readableOnly).toBe(true);
    expect(m.acceptedArtifactExtensions).toEqual(["@cinatra-ai/marketing-icp-artifact"]);
  });
  it("includes maxItems when bounded", () => {
    expect(buildSlotMeta(slot({ maxItems: 3 })).maxItems).toBe(3);
  });
});

describe("computeAutonomousSelectedRefs", () => {
  it("override collapses to the single narrowest ref", () => {
    const refs = computeAutonomousSelectedRefs(
      [cand("a"), cand("b"), cand("c")],
      slot({ resolutionMode: "override" }),
    );
    expect(refs).toHaveLength(1);
    expect(refs[0].artifactId).toBe("art-a");
  });
  it("accumulate keeps all, capped at maxItems", () => {
    const refs = computeAutonomousSelectedRefs(
      [cand("a"), cand("b"), cand("c")],
      slot({ resolutionMode: "accumulate", maxItems: 2 }),
    );
    expect(refs.map((r) => r.artifactId)).toEqual(["art-a", "art-b"]);
  });
  it("empty candidates → empty selection", () => {
    expect(computeAutonomousSelectedRefs([], slot())).toEqual([]);
  });
});

describe("computeRouteSelectedRefs", () => {
  it("interactive → [] (the user picks)", () => {
    expect(
      computeRouteSelectedRefs([cand("a")], slot({ selectionMode: "interactive" })),
    ).toEqual([]);
  });
  it("autonomous → pre-selected", () => {
    expect(
      computeRouteSelectedRefs([cand("a")], slot({ selectionMode: "autonomous" })),
    ).toHaveLength(1);
  });
});

describe("computeSelectionKey", () => {
  const base = {
    parentRunId: "run-1",
    parentPackageName: "@cinatra-ai/email-outreach-agent",
    slotId: "offeringContext",
    selectionMode: "interactive" as const,
  };
  it("is order-independent + dedup-stable (same set → same key)", () => {
    const k1 = computeSelectionKey({ ...base, refs: [cand("a"), cand("b")] });
    const k2 = computeSelectionKey({ ...base, refs: [cand("b"), cand("a"), cand("a")] });
    expect(k1).toBe(k2);
  });
  it("changes when the selected set changes", () => {
    const k1 = computeSelectionKey({ ...base, refs: [cand("a")] });
    const k2 = computeSelectionKey({ ...base, refs: [cand("a"), cand("b")] });
    expect(k1).not.toBe(k2);
  });
  it("changes when selectionMode changes (autonomous vs interactive)", () => {
    const k1 = computeSelectionKey({ ...base, refs: [cand("a")] });
    const k2 = computeSelectionKey({ ...base, selectionMode: "autonomous", refs: [cand("a")] });
    expect(k1).not.toBe(k2);
  });
  it("is a 64-char hex digest (safe LIKE prefix)", () => {
    const k = computeSelectionKey({ ...base, refs: [cand("a")] });
    expect(k).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("refTripleKey / canonicalizeTriples", () => {
  it("dedupes + sorts triples", () => {
    const out = canonicalizeTriples([cand("b"), cand("a"), cand("a")]);
    expect(out).toEqual([refTripleKey(cand("a")), refTripleKey(cand("b"))].sort());
    expect(out).toHaveLength(2);
  });
});

describe("parseUserResponseEnvelope", () => {
  it("parses a valid envelope", () => {
    const env = parseUserResponseEnvelope(
      JSON.stringify({
        slotId: "offeringContext",
        resolutionMode: "override",
        selectedRefs: [cand("a")],
      }),
    );
    expect(env.slotId).toBe("offeringContext");
    expect(env.resolutionMode).toBe("override");
    expect(env.selectedRefs[0].artifactId).toBe("art-a");
  });
  it("rejects non-JSON", () => {
    expect(() => parseUserResponseEnvelope("not json")).toThrow(ContextRouteError);
  });
  it("rejects a missing slotId", () => {
    expect(() =>
      parseUserResponseEnvelope(JSON.stringify({ resolutionMode: "accumulate", selectedRefs: [] })),
    ).toThrow(ContextRouteError);
  });
  it("defaults resolutionMode to accumulate + selectedRefs to []", () => {
    const env = parseUserResponseEnvelope(JSON.stringify({ slotId: "s" }));
    expect(env.resolutionMode).toBe("accumulate");
    expect(env.selectedRefs).toEqual([]);
  });
});

describe("revalidateSelectedRefs (security boundary)", () => {
  const candidates = [cand("a"), cand("b"), cand("c")];
  it("returns TRUSTED candidates (not body-supplied fields)", () => {
    const forged = [{ ...cand("a"), extension: "@evil/x", sourceScope: "workspace" as const }];
    const trusted = revalidateSelectedRefs({ submitted: forged, candidates, slot: slot() });
    expect(trusted[0].extension).toBe("@cinatra-ai/marketing-icp-artifact"); // trusted, not forged
    expect(trusted[0].sourceScope).toBe("user");
  });
  it("rejects a ref not in the trusted candidate set", () => {
    expect(() =>
      revalidateSelectedRefs({ submitted: [cand("zzz")], candidates, slot: slot() }),
    ).toThrow(/not in the trusted candidate set/);
  });
  it("enforces minItems", () => {
    expect(() =>
      revalidateSelectedRefs({ submitted: [], candidates, slot: slot({ minItems: 1 }) }),
    ).toThrow(/below_min_items|minItems/);
  });
  it("enforces maxItems", () => {
    expect(() =>
      revalidateSelectedRefs({
        submitted: [cand("a"), cand("b"), cand("c")],
        candidates,
        slot: slot({ maxItems: 2 }),
      }),
    ).toThrow(/maxItems|above_max_items/);
  });
  it("rejects multi-select on an override slot", () => {
    expect(() =>
      revalidateSelectedRefs({
        submitted: [cand("a"), cand("b")],
        candidates,
        slot: slot({ resolutionMode: "override" }),
      }),
    ).toThrow(/override/);
  });
  it("dedupes a double-submitted ref", () => {
    const trusted = revalidateSelectedRefs({
      submitted: [cand("a"), cand("a")],
      candidates,
      slot: slot(),
    });
    expect(trusted).toHaveLength(1);
  });
});

describe("buildSelectionRows", () => {
  it("interactive → selectedBy:user; autonomous → selectedBy:autonomous", () => {
    const trusted = [cand("a")];
    const inter = buildSelectionRows({
      orgId: "org-1",
      parentRunId: "run-1",
      parentPackageName: "@cinatra-ai/email-outreach-agent",
      slotId: "offeringContext",
      selectionMode: "interactive",
      trusted,
    });
    expect(inter[0].selectedBy).toBe("user");
    expect(inter[0].selectionMode).toBe("interactive");
    expect(inter[0].extension).toBe("@cinatra-ai/marketing-icp-artifact");
    const auto = buildSelectionRows({
      orgId: "org-1",
      parentRunId: "run-1",
      parentPackageName: "@cinatra-ai/email-outreach-agent",
      slotId: "offeringContext",
      selectionMode: "autonomous",
      trusted,
    });
    expect(auto[0].selectedBy).toBe("autonomous");
    expect(auto[0].selectionMode).toBe("autonomous");
  });
});
