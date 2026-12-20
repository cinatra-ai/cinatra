/**
 * A CONTEXT A PERSON ASSIGNS TO AN AGENT FOR A SCOPE REACHES THE AGENT'S RUNS
 * (cinatra#6458).
 *
 * The scope assignment screen's "Context artifacts" pane stores, per agent
 * package, slot and scope, the artifacts that supply background context to the
 * agent's runs (`agent_assigned_context`). A run receives context through one
 * road: the manifest-wide allocation the context gate plans. This suite pins
 * that the allocation of a run in the assigned scope carries the assigned
 * artifact (above what the resolver merely discovered), and that a run in
 * another scope does not.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";

vi.mock("server-only", () => ({}));

const readInstalledOasForPackage = vi.fn();
const resolveCandidates = vi.fn();
const readAgentContextSlotsFromOas = vi.fn();

type StoredRow = {
  agentPackageName: string;
  slotId: string;
  artifactId: string;
  scopeKind: string;
  scopeId: string;
};
let stored: StoredRow[] = [];

vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: (...a: unknown[]) => readInstalledOasForPackage(...a),
  resolveCandidates: (...a: unknown[]) => resolveCandidates(...a),
}));
vi.mock("@cinatra-ai/extensions/agent-context-slots-reader", () => ({
  readAgentContextSlotsFromOas: (...a: unknown[]) => readAgentContextSlotsFromOas(...a),
}));
// The store, as an in-memory table read at ONE exact scope, like the real one.
vi.mock("@/lib/agent-assigned-context-store", () => ({
  readAssignedContextForAgentScope: async (
    agentPackageName: string,
    scope: { scopeKind: string; scopeId: string },
  ) =>
    stored
      .filter(
        (r) =>
          r.agentPackageName === agentPackageName &&
          r.scopeKind === scope.scopeKind &&
          r.scopeId === scope.scopeId,
      )
      .map((r, i) => ({ ...r, position: i + 1, createdBy: "admin-1", createdAt: "" })),
}));

const { planAllocationForGate, __clearContextAllocationGateCache } = await import(
  "@/lib/artifacts/context-allocation-gate"
);

const AGENT = "@cinatra-ai/blog-draft-writer-agent";
const SLOT_ID = "brandVoice";

function slot(over: Partial<AgentContextSlot> = {}): AgentContextSlot {
  return {
    slotId: SLOT_ID,
    acceptedArtifactExtensions: ["@cinatra-ai/brand-voice-artifact"],
    selectionMode: "autonomous",
    resolutionMode: "override",
    minItems: 0,
    readableOnly: true,
    ...over,
  };
}

function candidate(id: string, sourceScope: "project" | "organization") {
  return {
    artifactId: id,
    representationRevisionId: `${id}-rev`,
    semanticAssertionId: `${id}-sem`,
    extension: "@cinatra-ai/brand-voice-artifact",
    sourceScope,
    ownerId: "owner-1",
  };
}

function gateFor(runId: string, projectId: string) {
  return {
    actor: { organizationId: "org-1" } as never,
    runId,
    trustedSlotPackageName: AGENT,
    projectId,
    assignmentScope: {
      snapshot: { v: 1, orgId: "org-1", projectId, teamIds: [] },
      durableOrgId: "org-1",
    },
  };
}

// The pool the resolver walks: a project voice (narrowest tier) and the
// organization's voice. An override resolver keeps only the narrowest tier.
const PROJECT_VOICE = candidate("project-voice", "project");
const ORG_VOICE = candidate("org-voice", "organization");

beforeEach(() => {
  vi.clearAllMocks();
  __clearContextAllocationGateCache();
  readInstalledOasForPackage.mockResolvedValue({});
  readAgentContextSlotsFromOas.mockReturnValue([slot()]);
  resolveCandidates.mockImplementation(async ({ slot: s }: { slot: AgentContextSlot }) =>
    s.resolutionMode === "override" ? [PROJECT_VOICE] : [PROJECT_VOICE, ORG_VOICE],
  );
  // A person assigned the organization's voice to this agent for project P.
  stored = [
    {
      agentPackageName: AGENT,
      slotId: SLOT_ID,
      artifactId: "org-voice",
      scopeKind: "project",
      scopeId: "project-p",
    },
  ];
});

function allocated(gate: Awaited<ReturnType<typeof planAllocationForGate>>) {
  return gate.allocation.slots[0].refs.map((r) => [r.artifactId, r.layer ?? "ambient"]);
}

describe("an assigned context reaches the runs of that agent in that scope", () => {
  it("a run in the assigned project gets the assigned artifact as its context", async () => {
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([["org-voice", "assigned"]]);
  });

  it("a run in another project does not get it", async () => {
    const gate = await planAllocationForGate(gateFor("run-q", "project-q"));
    expect(allocated(gate)).toEqual([["project-voice", "ambient"]]);
  });

  it("an accumulating slot puts the assigned artifact first", async () => {
    readAgentContextSlotsFromOas.mockReturnValue([
      slot({ resolutionMode: "accumulate", maxItems: 1 }),
    ]);
    const inScope = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(inScope)).toEqual([["org-voice", "assigned"]]);
    const otherScope = await planAllocationForGate(gateFor("run-q", "project-q"));
    expect(allocated(otherScope)).toEqual([["project-voice", "ambient"]]);
  });

  it("an assignment never adds an artifact the run's actor cannot read", async () => {
    resolveCandidates.mockResolvedValue([PROJECT_VOICE]);
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([["project-voice", "ambient"]]);
  });

  it("a workspace assignment reaches a run in any project", async () => {
    stored = [{ ...stored[0], scopeKind: "workspace", scopeId: "__workspace__" }];
    const gate = await planAllocationForGate(gateFor("run-q", "project-q"));
    expect(allocated(gate)).toEqual([["org-voice", "assigned"]]);
  });
});
