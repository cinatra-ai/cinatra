/**
 * cinatra#3032 (epic #3023, lifecycle-c W8) — acceptance item 5, "An
 * incompatible declaration is refused at install".
 *
 * Plan (C) item 0.29: "The declaration is static and checked at install against
 * the children's slots: the parent slot accepts every extension the child slot
 * accepts, its cardinality fits the child's bounds, the resolution mode matches,
 * a read-only child slot receives read-only references, and the child receives
 * the pinned revisions the parent's selection finalized; a conflict refuses the
 * install."
 *
 * Both halves are proved: the check itself, one conflict class at a time, and
 * the install pipeline actually refusing on it — pre-mutation, with the
 * materialized dir reclaimed, exactly as the host/SDK compatibility gate beside
 * it behaves.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  checkParentSatisfiedContextSlots,
  readContextSlotComposition,
} from "@/lib/extension-host-compat";
import {
  installExtensionFromRegistry,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { contextSlotProblemsInFlow, flowIndex } from "../../../packages/extensions/check/src/context-slots.mjs";

const REGISTRY = "https://registry.cinatra.ai";
const PARENT = "@cinatra-ai/pipeline-agent";
const CHILD = "@cinatra-ai/idea-agent";

type SlotOverrides = Record<string, unknown>;

function slot(slotId: string, over: SlotOverrides = {}): Record<string, unknown> {
  return {
    slotId,
    acceptedArtifactExtensions: ["@example/house-style-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    maxItems: 5,
    ...over,
  };
}

/** A composed document: the composite agent, one embedded agent, one line. */
function composed(input: {
  parentSlot?: SlotOverrides;
  childSlot?: SlotOverrides;
  lines?: unknown;
}): Record<string, unknown> {
  return {
    component_type: "Flow",
    id: "pipeline-flow",
    nodes: [{ $component_ref: "idea-flow-node" }],
    start_node: { $component_ref: "start" },
    metadata: {
      cinatra: {
        packageName: PARENT,
        contextSlots: [slot("brandVoice", input.parentSlot ?? {})],
        parentSatisfiedContextSlots:
          input.lines ?? [
            { parentSlotId: "brandVoice", childPackage: CHILD, childSlotId: "ideaContext" },
          ],
      },
    },
    $referenced_components: {
      "idea-flow": {
        component_type: "Flow",
        id: "idea-flow",
        nodes: [{ $component_ref: "idea-work" }],
        start_node: { $component_ref: "idea-start" },
        metadata: {
          cinatra: {
            packageName: CHILD,
            contextSlots: [slot("ideaContext", input.childSlot ?? {})],
          },
        },
      },
    },
  };
}

function verdict(input: Parameters<typeof composed>[0]) {
  return checkParentSatisfiedContextSlots(readContextSlotComposition(composed(input)));
}

/**
 * A three-deep composition: the composite embeds a middle agent that is ITSELF
 * a composite and declares its own line onto a grandchild. The loader reads a
 * declaration off EVERY carrier and enforces it at mount, so the install gate
 * that exists to refuse it first has to look in the same places.
 */
const MIDDLE = "@cinatra-ai/section-agent";
const GRANDCHILD = "@cinatra-ai/research-agent";
function nested(middleLine: Record<string, unknown>, grandchildSlot: SlotOverrides = {}) {
  return {
    component_type: "Flow",
    id: "pipeline-flow",
    nodes: [{ $component_ref: "section-flow-node" }],
    start_node: { $component_ref: "start" },
    metadata: {
      cinatra: { packageName: PARENT, contextSlots: [slot("brandVoice")] },
    },
    $referenced_components: {
      "section-flow": {
        component_type: "Flow",
        id: "section-flow",
        nodes: [{ $component_ref: "research-flow-node" }],
        start_node: { $component_ref: "section-start" },
        metadata: {
          cinatra: {
            packageName: MIDDLE,
            contextSlots: [slot("sectionContext")],
            parentSatisfiedContextSlots: [middleLine],
          },
        },
        $referenced_components: {
          "research-flow": {
            component_type: "Flow",
            id: "research-flow",
            nodes: [{ $component_ref: "research-work" }],
            start_node: { $component_ref: "research-start" },
            metadata: {
              cinatra: {
                packageName: GRANDCHILD,
                contextSlots: [slot("researchContext", grandchildSlot)],
              },
            },
          },
        },
      },
    },
  };
}

describe("the install gate reads every carrier, and reads a present declaration strictly", () => {
  it("refuses a NESTED composite's incompatible line, not only the root's", () => {
    const bad = checkParentSatisfiedContextSlots(
      readContextSlotComposition(
        nested(
          {
            parentSlotId: "sectionContext",
            childPackage: GRANDCHILD,
            childSlotId: "researchContext",
          },
          { readableOnly: true },
        ),
      ),
    );
    expect(bad.compatible).toBe(false);
    expect(bad.compatible === false && bad.conflicts.join(" ")).toContain("read-only");
  });

  it("accepts a nested composite's compatible line", () => {
    const ok = checkParentSatisfiedContextSlots(
      readContextSlotComposition(
        nested({
          parentSlotId: "sectionContext",
          childPackage: GRANDCHILD,
          childSlotId: "researchContext",
        }),
      ),
    );
    expect(ok).toEqual({ compatible: true });
  });

  it("refuses a nested composite's line naming a slot that carrier does not declare", () => {
    const bad = checkParentSatisfiedContextSlots(
      readContextSlotComposition(
        nested({
          parentSlotId: "brandVoice", // the ROOT's slot, not this carrier's
          childPackage: GRANDCHILD,
          childSlotId: "researchContext",
        }),
      ),
    );
    expect(bad.compatible).toBe(false);
  });

  it("a PRESENT but malformed declaration is a refusal, never a silent 'nothing to check'", () => {
    // One stray key. The fail-quiet reader empties the WHOLE declaration, which
    // at this gate would read as "declares nothing" and INSTALL an otherwise
    // incompatible package, deferring the failure to the mount.
    const bad = verdict({
      childSlot: { readableOnly: true },
      lines: [
        {
          parentSlotId: "brandVoice",
          childPackage: CHILD,
          childSlotId: "ideaContext",
          note: "typo",
        },
      ],
    });
    expect(bad.compatible).toBe(false);
    expect(bad.compatible === false && bad.conflicts.join(" ")).toContain("malformed");
  });

  it("a wrong slot list is a refusal that names the agent and the slot (cinatra#7743)", () => {
    const wrong = { acceptedArtifactExtensions: [{}] };
    const says = "acceptedArtifactExtensions[0] names neither a package (artifact) nor a file form (mimeTypes)";
    expect(verdict({ lines: [], parentSlot: wrong })).toEqual({
      compatible: false,
      conflicts: [`${PARENT}: context slot "brandVoice": ${says}`],
    });
    expect(verdict({ lines: [], childSlot: wrong })).toEqual({
      compatible: false,
      conflicts: [`${CHILD}: context slot "ideaContext": ${says}`],
    });
  });

  it("an ABSENT declaration is still compatible", () => {
    const c = readContextSlotComposition(composed({ lines: [] }));
    expect(checkParentSatisfiedContextSlots(c)).toEqual({ compatible: true });
    expect(c.malformed).toEqual([]);
  });
});

describe("readContextSlotComposition — the composed document's own declarations", () => {
  it("reads the composite agent's slots, its lines and every embedded agent's slots", () => {
    const c = readContextSlotComposition(composed({}));
    expect(c.packageName).toBe(PARENT);
    expect(c.parentSlots.map((s) => s.slotId)).toEqual(["brandVoice"]);
    expect(c.lines).toEqual([
      { parentSlotId: "brandVoice", childPackage: CHILD, childSlotId: "ideaContext" },
    ]);
    expect(c.children).toEqual([
      {
        packageName: CHILD,
        slots: [expect.objectContaining({ slotId: "ideaContext" })],
        lines: [],
      },
    ]);
    // EVERY carrier, the composite itself first — the same set the loader walks.
    expect(c.carriers?.map((x) => x.packageName)).toEqual([PARENT, CHILD]);
    expect(c.malformed).toEqual([]);
  });

  it("reads nothing from a document that is not one", () => {
    for (const bad of [null, undefined, 7, "flow", []]) {
      expect(readContextSlotComposition(bad)).toEqual({
        packageName: null,
        parentSlots: [],
        lines: [],
        children: [],
      });
    }
  });
});

describe("acceptance item 5 — an incompatible declaration is refused", () => {
  it("passes a declaration that fits the child in every respect", () => {
    expect(verdict({}).compatible).toBe(true);
  });

  it("passes a composition that declares no line at all", () => {
    expect(verdict({ lines: [] }).compatible).toBe(true);
  });

  it("refuses an extension the child accepts and the parent's slot does not", () => {
    const v = verdict({
      childSlot: {
        acceptedArtifactExtensions: [
          "@example/house-style-artifact",
          "@example/style-guide-artifact",
        ],
      },
    });
    expect(v.compatible).toBe(false);
    if (v.compatible) throw new Error("unreachable");
    expect(v.conflicts.join("\n")).toMatch(/@example\/style-guide-artifact/);
    expect(v.conflicts.join("\n")).toMatch(/hand down nothing for those/);
  });

  const IDEA = "@example/idea-artifact";
  const VOICE = "@example/voice-artifact";
  const form = (...mimeTypes: string[]) => ({ mimeTypes });
  const between = (parent: unknown[], child: unknown[]) =>
    verdict({ parentSlot: { acceptedArtifactExtensions: parent }, childSlot: { acceptedArtifactExtensions: child } });

  it.each([
    ["the same form", [form("application/pdf")], [form("application/pdf")]],
    ["the same forms and packages in another order", [VOICE, form("image/*", "application/pdf")], [form("application/pdf", "image/*"), VOICE]],
    ["a package as a name and as an object", [{ artifact: VOICE }], [VOICE]],
    ["packages only, and more of them in this agent's slot", [VOICE, IDEA], [VOICE]],
  ])("passes two slots with %s (cinatra#7743)", (_text, parent, child) => {
    expect(between(parent, child)).toEqual({ compatible: true });
  });

  it.each([
    ["another form", [form("application/pdf")], [form("image/png")]],
    ["the family in this agent's slot and one form of it in the child's", [form("image/*")], [form("image/png")]],
    ["one form in this agent's slot and its family in the child's", [form("image/png")], [form("image/*")]],
    ["the package whole in this agent's slot and one form of it in the child's", [VOICE], [{ artifact: VOICE, ...form("text/plain") }]],
    ["one form of the package in this agent's slot and the package whole in the child's", [{ artifact: VOICE, ...form("text/plain") }], [VOICE]],
    ["a package more in this agent's slot", [VOICE, form("application/pdf")], [form("application/pdf")]],
    ["a form more in this agent's slot", [VOICE, form("application/pdf")], [VOICE]],
    ["a package more in the child's slot", [form("application/pdf")], [VOICE, form("application/pdf")]],
  ])("refuses two slots with %s (cinatra#7743)", (_text, parent, child) => {
    const v = between(parent, child);
    expect(v).toEqual({ compatible: false, conflicts: [expect.stringMatching(/with a file form in one of them, both must name the same entries$/)] });
  });

  it("refuses a cardinality that does not fit the child's bounds", () => {
    const tooMany = verdict({ parentSlot: { maxItems: 9 }, childSlot: { maxItems: 3 } });
    expect(tooMany.compatible).toBe(false);
    if (tooMany.compatible) throw new Error("unreachable");
    expect(tooMany.conflicts.join("\n")).toMatch(/outside\s+the child's bounds/);

    const tooFew = verdict({ parentSlot: { minItems: 0 }, childSlot: { minItems: 1 } });
    expect(tooFew.compatible).toBe(false);

    // An unbounded parent slot cannot fit a child that bounds itself.
    const unbounded = verdict({ parentSlot: { maxItems: undefined }, childSlot: { maxItems: 3 } });
    expect(unbounded.compatible).toBe(false);
  });

  it("refuses a resolution mode that does not match", () => {
    const v = verdict({ parentSlot: { resolutionMode: "override" } });
    expect(v.compatible).toBe(false);
    if (v.compatible) throw new Error("unreachable");
    expect(v.conflicts.join("\n")).toMatch(/resolves "override" and the child expects "accumulate"/);
  });

  it("refuses a writable reference handed into a read-only child slot", () => {
    const v = verdict({ childSlot: { readableOnly: true } });
    expect(v.compatible).toBe(false);
    if (v.compatible) throw new Error("unreachable");
    expect(v.conflicts.join("\n")).toMatch(/read-only/);

    // A read-only parent into a read-only child is fine, and so is a read-only
    // parent into a child that does not ask for it.
    expect(
      verdict({ parentSlot: { readableOnly: true }, childSlot: { readableOnly: true } }).compatible,
    ).toBe(true);
    expect(verdict({ parentSlot: { readableOnly: true } }).compatible).toBe(true);
  });

  it("refuses a line that names a slot this agent does not declare", () => {
    const v = verdict({
      lines: [{ parentSlotId: "absent", childPackage: CHILD, childSlotId: "ideaContext" }],
    });
    expect(v.compatible).toBe(false);
    if (v.compatible) throw new Error("unreachable");
    expect(v.conflicts.join("\n")).toMatch(/declares no context slot "absent"/);
  });

  it("refuses a line that names an agent this one does not embed, or a slot it does not declare", () => {
    const noAgent = verdict({
      lines: [
        { parentSlotId: "brandVoice", childPackage: "@cinatra-ai/absent", childSlotId: "x" },
      ],
    });
    expect(noAgent.compatible).toBe(false);
    if (noAgent.compatible) throw new Error("unreachable");
    expect(noAgent.conflicts.join("\n")).toMatch(/embeds no agent/);

    const noSlot = verdict({
      lines: [{ parentSlotId: "brandVoice", childPackage: CHILD, childSlotId: "absent" }],
    });
    expect(noSlot.compatible).toBe(false);
    if (noSlot.compatible) throw new Error("unreachable");
    expect(noSlot.conflicts.join("\n")).toMatch(/declares no context slot "absent"/);
  });

  it("refuses two lines for one child slot — one line per child slot", () => {
    const line = {
      parentSlotId: "brandVoice",
      childPackage: CHILD,
      childSlotId: "ideaContext",
    };
    const v = verdict({ lines: [line, { ...line }] });
    expect(v.compatible).toBe(false);
    if (v.compatible) throw new Error("unreachable");
    expect(v.conflicts.join("\n")).toMatch(/declared twice/);
  });
});

describe("installExtensionFromRegistry — the context-slot gate refuses the install", () => {
  function gateDeps(oas: unknown, overrides: Partial<InstallPipelineDeps> = {}) {
    const calls = { begin: 0, requested: 0, approved: 0, provenance: 0, gc: [] as string[] };
    const deps: InstallPipelineDeps = {
      ...makeTestInstallPipelineDeps(),
      resolveIntegrity: async () => ({ integrity: "sha512-abc", registryUrl: REGISTRY }),
      materialize: async () => ({
        storeDir: "/store/pipeline/new-digest",
        digest: "new-digest",
        integrity: "sha512-abc",
        contentHash: "ch",
      }),
      readRequestedPorts: async () => [],
      readDeclaredCompat: async () => ({ sdkAbiRange: null }),
      readComposedAgentOas: async () => oas,
      recordProvenance: async () => {
        calls.provenance++;
      },
      recordRequestedGrant: async () => {
        calls.requested++;
      },
      approveGrant: async () => {
        calls.approved++;
      },
      beginInstallOp: async () => {
        calls.begin++;
      },
      advanceInstallOpPhase: async () => {},
      gcStoreDir: async (dir) => {
        calls.gc.push(dir);
      },
      ...overrides,
    };
    return { deps, calls };
  }

  it("REFUSES a fresh install on an incompatible declaration — pre-mutation, actionable, GC'd", async () => {
    const { deps, calls } = gateDeps(
      composed({ parentSlot: { resolutionMode: "override" } }),
    );
    await expect(
      installExtensionFromRegistry({ packageName: PARENT, version: "1.0.0", orgId: null }, deps),
    ).rejects.toThrow(/install refused[^]*parent-satisfied context slots[^]*resolves "override"/);
    // Fully inert: NO journal begin, NO grant request/approve, NO provenance.
    expect(calls).toMatchObject({ begin: 0, requested: 0, approved: 0, provenance: 0 });
    expect(calls.gc).toEqual(["/store/pipeline/new-digest"]);
  });

  it("PASSES a compatible declaration, and a package that carries no document at all", async () => {
    for (const oas of [composed({}), null]) {
      const { deps, calls } = gateDeps(oas);
      const r = await installExtensionFromRegistry(
        { packageName: PARENT, version: "1.0.0", orgId: null },
        deps,
      );
      expect(r.installed).toBe(true);
      expect(calls.gc).toEqual([]);
    }
  });

  it("no readComposedAgentOas wired (legacy/unit deps) → no install-time slot gate", async () => {
    const { deps } = gateDeps(composed({ parentSlot: { resolutionMode: "override" } }));
    delete (deps as { readComposedAgentOas?: unknown }).readComposedAgentOas;
    const r = await installExtensionFromRegistry(
      { packageName: PARENT, version: "1.0.0", orgId: null },
      deps,
    );
    expect(r.installed).toBe(true);
  });
});

// The flows the loader reads, in the table of the loader's own test: the install gate and the package check
// read the slot declarations of the same ones.
const PLACED_ROWS = JSON.parse(
  readFileSync(new URL("../../../docker/wayflow/tests/fixtures/placed_context_steps.json", import.meta.url), "utf8"),
) as { name: string; flow: Record<string, unknown>; flows: string[] }[];

type Node = Record<string, unknown>;
/** The document with a slot list on every component, and on everything in the data that looks like one. */
function declaring(value: unknown, slotsFor: (id: string) => unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => declaring(item, slotsFor));
  if (!value || typeof value !== "object") return value;
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, declaring(v, slotsFor)])) as Node;
  if (typeof out.id !== "string" && !("component_type" in out)) return out;
  const meta = (out.metadata ?? {}) as { cinatra?: Node };
  const id = String(out.id || "no-id");
  const packageName = `@made-up/${id}`;
  return { ...out, metadata: { ...meta, cinatra: { ...meta.cinatra, packageName, contextSlots: slotsFor(id) } } };
}

describe("the slot lists the loader reads are the ones the gate and the check read", () => {
  it.each(PLACED_ROWS)("$name", (row) => {
    const embedded = [...row.flows];
    embedded.splice(embedded.indexOf(String(row.flow.id ?? "")), 1);
    const gate = readContextSlotComposition(declaring(row.flow, () => [slot("x")]));
    expect((gate.carriers ?? []).slice(1).map((c) => c.packageName).sort())
      .toEqual(embedded.map((id) => `@made-up/${id || "no-id"}`).sort());
    // Each declaration has an error of its own, so the check names which ones it read.
    const wrong = declaring(row.flow, (id) => [{ slotId: `of-${id}` }]);
    expect(contextSlotProblemsInFlow(wrong).map((problem) => problem.split(":")[0]).sort())
      .toEqual(row.flows.map((id) => `context slot "of-${id || "no-id"}"`).sort());
  });
});

it("reads a slot with a file form as the loader does, also in an embedded flow (one table with the loader's test)", () => {
  const { fileFormDocument: row } = JSON.parse(
    readFileSync(new URL("../../../docker/wayflow/tests/fixtures/context_slot_entries.json", import.meta.url), "utf8"),
  ) as { fileFormDocument: { document: Node; slots: Record<string, Record<string, unknown>> } };
  const gate = readContextSlotComposition(row.document);
  expect(gate.malformed).toEqual([]);
  expect(Object.fromEntries((gate.carriers ?? []).map((c) =>
    [c.packageName, Object.fromEntries(c.slots.map((s) => [s.slotId, s.acceptedArtifactExtensions]))]))).toEqual(row.slots);
  expect(contextSlotProblemsInFlow(row.document)).toEqual([]);
  // The check judges the same two lists: a wrong form in either is its problem.
  for (const form of ["application/pdf", "image/*"]) {
    const wrong = JSON.parse(JSON.stringify(row.document).replace(`"${form}"`, '"*/*"')) as Node;
    expect(contextSlotProblemsInFlow(wrong)).toEqual([expect.stringMatching(/mimeTypes\[0\] must be a file form/)]);
    expect(readContextSlotComposition(wrong).malformed).toEqual([expect.stringMatching(/mimeTypes\[0\] must be a file form/)]);
  }
});

it("refuses a line that two different embedded agents fit, in the loader's sentence (one case with the loader's test)", () => {
  const { twoAgentsForOneLine: row } = JSON.parse(
    readFileSync(new URL("../../../docker/wayflow/tests/fixtures/context_slot_entries.json", import.meta.url), "utf8"),
  ) as { twoAgentsForOneLine: { document: Node; sentence: string } };
  const judged = (document: Node) => checkParentSatisfiedContextSlots(readContextSlotComposition(document));
  expect(judged(row.document)).toEqual({ compatible: false, conflicts: [expect.stringContaining(row.sentence)] });
  // One agent run by two nodes is one agent: this rule does not refuse it.
  const one = JSON.parse(JSON.stringify(row.document)) as { $referenced_components: Record<string, Node> };
  delete one.$referenced_components["child-b"];
  one.$referenced_components["call-b"]!.subflow = { $component_ref: "child-a" };
  expect(judged(one as unknown as Node)).toEqual({ compatible: true });
});

describe("an embedded agent is counted and owned by the name the loader asks under", () => {
  const { twoAgentsForOneLine: row } = JSON.parse(
    readFileSync(new URL("../../../docker/wayflow/tests/fixtures/context_slot_entries.json", import.meta.url), "utf8"),
  ) as { twoAgentsForOneLine: { document: Node; sentence: string } };
  /** The second agent named on its flow, on the node that runs it, or both. */
  const namedOn = (onDefinition: boolean, onNode: boolean, other?: string) => {
    const document = JSON.parse(JSON.stringify(row.document)) as { $referenced_components: Record<string, Node> };
    const table = document.$referenced_components;
    const cinatra = (table["child-b"]!.metadata as { cinatra: { packageName?: string } }).cinatra;
    const name = cinatra.packageName;
    if (!onDefinition) delete cinatra.packageName;
    if (onNode) table["call-b"]!.metadata = { cinatra: { packageName: other ?? name } };
    return document;
  };
  const judged = (document: unknown) => checkParentSatisfiedContextSlots(readContextSlotComposition(document));

  it.each([
    ["on the definition", true, false],
    ["on the node", false, true],
    ["on both", true, true],
  ])("the name %s: two agents fit the line", (_where, onDefinition, onNode) => {
    expect(judged(namedOn(onDefinition, onNode))).toEqual({
      compatible: false,
      conflicts: [expect.stringContaining(row.sentence)],
    });
    // Alone, the same agent is the one the line names.
    const alone = namedOn(onDefinition, onNode);
    delete alone.$referenced_components["child-a"];
    delete alone.$referenced_components["call-a"];
    (alone as unknown as { nodes: unknown[] }).nodes.shift();
    expect(judged(alone)).toEqual({ compatible: true });
  });

  const twoNames = (own: string) =>
    `ambiguous owner package for declared contextSlots: ${[own, "@made-up/other-agent"].sort().join(", ")}`;
  const refusedWith = (conflict: string) => ({ compatible: false, conflicts: expect.arrayContaining([conflict]) });
  /** The document as an agent that another one embeds: its line stands in an embedded flow. */
  const embedded = (document: Node) => ({
    component_type: "Flow",
    id: "outer",
    nodes: [{ $component_ref: "call-root" }],
    $referenced_components: {
      "call-root": { component_type: "FlowNode", id: "call-root", subflow: { $component_ref: "root" } },
      root: document,
    },
  });

  it("two different names are refused where a line stands, at the root or in an embedded agent", () => {
    const document = namedOn(true, true, "@made-up/other-agent") as unknown as Node;
    expect(judged(document)).toEqual(refusedWith(twoNames("@made-up/child-agent")));
    expect(judged(embedded(document))).toEqual(refusedWith(twoNames("@made-up/child-agent")));
  });

  it("two different names of the root agent are refused too", () => {
    const document = namedOn(true, false) as unknown as { $referenced_components: Record<string, Node> };
    delete document.$referenced_components["child-b"];
    document.$referenced_components["call-b"] = {
      component_type: "FlowNode",
      id: "call-b",
      subflow: { $component_ref: "root" },
      metadata: { cinatra: { packageName: "@made-up/other-agent" } },
    };
    expect(judged(document)).toEqual(refusedWith(twoNames("@made-up/root-agent")));
  });

  it.each([["as written", false], ["the other node first", true]])(
    "an unnamed agent that two nodes name differently is refused, %s (one case with the loader's test)",
    (_order, turned) => {
      const { oneAgentTwoNames } = JSON.parse(
        readFileSync(new URL("../../../docker/wayflow/tests/fixtures/context_slot_entries.json", import.meta.url), "utf8"),
      ) as { oneAgentTwoNames: { document: Node; sentence: string } };
      const document = JSON.parse(JSON.stringify(oneAgentTwoNames.document)) as {
        nodes: unknown[];
        $referenced_components: Record<string, Node>;
      };
      if (turned) {
        document.nodes.reverse();
        document.$referenced_components = Object.fromEntries(Object.entries(document.$referenced_components).reverse());
      }
      expect(judged(document)).toEqual(refusedWith(expect.stringContaining(oneAgentTwoNames.sentence)));
    },
  );

  it("without a line no owner is judged", () => {
    const document = namedOn(true, true, "@made-up/other-agent") as unknown as {
      metadata: { cinatra: { parentSatisfiedContextSlots?: unknown } };
    };
    delete document.metadata.cinatra.parentSatisfiedContextSlots;
    expect(judged(document)).toEqual({ compatible: true });
    expect(readContextSlotComposition(document).malformed).toEqual([]);
  });
});

it("makes one scope per table over the whole reading, however many edges a flow has, with that table's entries only", () => {
  const made = (edges: number) => {
    const table: Record<string, Node> = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`n${i}`, { component_type: "ApiNode", id: `n${i}` }]),
    );
    table.n2!.$referenced_components = { inner: { component_type: "ApiNode", id: "inner" } };
    const ends = { from_node: { $component_ref: "n0" }, to_node: { $component_ref: "n1" } };
    const doc = {
      component_type: "Flow",
      id: "root",
      nodes: Object.keys(table).map((name) => ({ $component_ref: name })),
      control_flow_connections: Array.from({ length: edges }, (_, i) => ({ component_type: "ControlFlowEdge", id: `e${i}`, ...ends })),
      $referenced_components: table,
    };
    const create = vi.spyOn(Object, "create");
    flowIndex(doc);
    // A scope with a table is made over the one around it: the number of entries each one made holds itself.
    const sizes = create.mock.calls.filter((call) => call.length === 2).map((call) => Object.keys(call[1]!).length);
    create.mockRestore();
    return sizes.sort((a, b) => a - b);
  };
  expect(made(10)).toEqual([1, 50]);
  expect(made(1000)).toEqual([1, 50]);
});
