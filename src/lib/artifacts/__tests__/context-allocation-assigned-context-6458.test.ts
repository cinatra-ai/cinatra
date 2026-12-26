/**
 * A CONTEXT A PERSON ASSIGNS TO AN AGENT FOR A SCOPE REACHES THE AGENT'S RUNS
 * (cinatra#6458).
 *
 * The scope assignment screen's "Context artifacts" pane stores, per agent
 * package, slot and scope, the artifacts that supply background context to the
 * agent's runs (`agent_assigned_context`). A run receives context through one
 * road: the manifest-wide allocation the context gate plans. This suite pins
 * that the allocation of a run in the assigned scope carries the assigned
 * artifact (above what the resolver merely discovered, in the assignment's own
 * precedence), and that a run in another scope does not.
 *
 * The resolver double applies the production resolver's project rule
 * (`context-resolver.ts`): with a project, only that project's artifacts; with
 * none, only artifacts bound to no project. It also applies the override cut
 * (narrowest tier only), so neither rule can be hidden from the gate.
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
  position: number;
};
let stored: StoredRow[] = [];

vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: (...a: unknown[]) => readInstalledOasForPackage(...a),
  resolveCandidates: (...a: unknown[]) => resolveCandidates(...a),
}));
vi.mock("@cinatra-ai/extensions/agent-context-slots-reader", () => ({
  readAgentContextSlotsFromOas: (...a: unknown[]) => readAgentContextSlotsFromOas(...a),
}));
// The store, as an in-memory table read at ONE exact scope and ordered by
// `position` then `artifact_id`, like the real one.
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
      .sort((a, b) => a.position - b.position || a.artifactId.localeCompare(b.artifactId))
      .map((r) => ({ ...r, createdBy: "admin-1", createdAt: "" })),
}));

const { planAllocationForGate, __clearContextAllocationGateCache } = await import(
  "@/lib/artifacts/context-allocation-gate"
);

const AGENT = "@made-up-vendor/writer-agent";
const SLOT_ID = "brandVoice";
const WEIGHT = { project: 0, user: 1, team: 2, organization: 3, workspace: 4 } as const;

function slot(over: Partial<AgentContextSlot> = {}): AgentContextSlot {
  return {
    slotId: SLOT_ID,
    acceptedArtifactExtensions: ["@made-up-vendor/voice-artifact"],
    selectionMode: "autonomous",
    resolutionMode: "override",
    minItems: 0,
    readableOnly: true,
    ...over,
  };
}

type Artifact = {
  id: string;
  sourceScope: keyof typeof WEIGHT;
  /** The artifact's project binding; null = bound to no project. */
  projectId: string | null;
};
let world: Artifact[] = [];

function ref(a: Artifact) {
  return {
    artifactId: a.id,
    representationRevisionId: `${a.id}-rev`,
    semanticAssertionId: `${a.id}-sem`,
    extension: "@made-up-vendor/voice-artifact",
    sourceScope: a.sourceScope,
    ownerId: "owner-1",
  };
}

/** The production resolver's project rule and override cut, nothing more. */
function resolverDouble(input: { slot: AgentContextSlot; projectId: string | undefined }) {
  const visible = world
    .filter((a) =>
      input.projectId !== undefined ? a.projectId === input.projectId : a.projectId === null,
    )
    .sort((a, b) => WEIGHT[a.sourceScope] - WEIGHT[b.sourceScope] || a.id.localeCompare(b.id));
  if (input.slot.resolutionMode === "override" && visible.length > 0) {
    const narrowest = visible[0].sourceScope;
    return visible.filter((a) => a.sourceScope === narrowest).map(ref);
  }
  return visible.map(ref);
}

function gateFor(runId: string, projectId: string) {
  return {
    actor: { organizationId: "org-1" } as never,
    runId,
    slotId: SLOT_ID,
    runPackageName: AGENT,
    trustedSlotPackageName: AGENT,
    projectId,
    assignmentScope: {
      snapshot: { v: 1, orgId: "org-1", projectId, teamIds: [] },
      durableOrgId: "org-1",
    },
  };
}

function row(artifactId: string, scopeKind: string, scopeId: string, position: number): StoredRow {
  return { agentPackageName: AGENT, slotId: SLOT_ID, artifactId, scopeKind, scopeId, position };
}

beforeEach(() => {
  vi.clearAllMocks();
  __clearContextAllocationGateCache();
  readInstalledOasForPackage.mockResolvedValue({});
  readAgentContextSlotsFromOas.mockReturnValue([slot()]);
  resolveCandidates.mockImplementation(async (input) => resolverDouble(input));
  // Project P has its own voice; the organization's voice is bound to no
  // project, which is what the screen lets a person assign at any scope.
  world = [
    { id: "project-voice", sourceScope: "project", projectId: "project-p" },
    { id: "org-voice", sourceScope: "organization", projectId: null },
  ];
  // A person assigned the organization's voice to this agent for project P.
  stored = [row("org-voice", "project", "project-p", 1)];
});

function allocated(gate: Awaited<ReturnType<typeof planAllocationForGate>>) {
  return gate.allocation.slots[0].refs.map((r) => [r.artifactId, r.layer ?? "ambient"]);
}

describe("an assigned context reaches the runs of that agent in that scope", () => {
  it("plans the embedded declaration with the child's assigned context", async () => {
    const runPackageName = "@example-org/parent-agent";
    const child = {
      component_type: "Flow", id: "child", nodes: [],
      metadata: { cinatra: { packageName: AGENT, contextSlots: [slot()] } },
    };
    readInstalledOasForPackage.mockResolvedValueOnce({
      metadata: { cinatra: { packageName: runPackageName } },
      nodes: [{ $component_ref: "caller" }],
      $referenced_components: {
        child,
        caller: {
          component_type: "FlowNode", subflow: { $component_ref: "child" },
          metadata: { cinatra: { packageName: AGENT } },
        },
      },
    });
    const reader = await vi.importActual<typeof import("@cinatra-ai/extensions/agent-context-slots-reader")>(
      "@cinatra-ai/extensions/agent-context-slots-reader",
    );
    readAgentContextSlotsFromOas.mockImplementationOnce(reader.readAgentContextSlotsFromOas);
    const gate = await planAllocationForGate({ ...gateFor("run-p", "project-p"), runPackageName });
    expect(readInstalledOasForPackage).toHaveBeenCalledWith(runPackageName);
    expect(readAgentContextSlotsFromOas).toHaveBeenCalledWith(child);
    expect(allocated(gate)).toEqual([["org-voice", "assigned"]]);
  });

  it("a run in the assigned project gets the assigned artifact as its context", async () => {
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([["org-voice", "assigned"]]);
  });

  it("a run in another project does not get it", async () => {
    world.push({ id: "q-voice", sourceScope: "project", projectId: "project-q" });
    const gate = await planAllocationForGate(gateFor("run-q", "project-q"));
    expect(allocated(gate)).toEqual([["q-voice", "ambient"]]);
  });

  it("an accumulating slot puts the assigned artifact first", async () => {
    readAgentContextSlotsFromOas.mockReturnValue([
      slot({ resolutionMode: "accumulate", maxItems: 1 }),
    ]);
    const inScope = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(inScope)).toEqual([["org-voice", "assigned"]]);
  });

  it("an assignment never adds an artifact the run's actor cannot read", async () => {
    world = world.filter((a) => a.id !== "org-voice");
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([["project-voice", "ambient"]]);
  });

  it("a workspace assignment reaches a run in any project", async () => {
    stored = [row("org-voice", "workspace", "__workspace__", 1)];
    const gate = await planAllocationForGate(gateFor("run-q", "project-q"));
    expect(allocated(gate)).toEqual([["org-voice", "assigned"]]);
  });

  it("ambient discovery for a project run is unchanged: unbound artifacts stay out", async () => {
    stored = [];
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([["project-voice", "ambient"]]);
  });
});

describe("maxItems keeps the assignments in their precedence: narrower scope, then position", () => {
  beforeEach(() => {
    // The ids and tiers are chosen so the shared comparator (tier, then id)
    // would pick a DIFFERENT subset than the assignment order.
    world = [
      { id: "a-user-voice", sourceScope: "user", projectId: null },
      { id: "b-org-voice", sourceScope: "organization", projectId: null },
      { id: "c-workspace-voice", sourceScope: "workspace", projectId: null },
      { id: "d-workspace-voice", sourceScope: "workspace", projectId: null },
    ];
    stored = [
      // Organization scope: the comparator's favourite, but the broader scope.
      row("a-user-voice", "organization", "org-1", 1),
      // Project scope, positions written out of id order.
      row("c-workspace-voice", "project", "project-p", 1),
      row("b-org-voice", "project", "project-p", 2),
      // Workspace scope.
      row("d-workspace-voice", "workspace", "__workspace__", 1),
    ];
  });

  it("a slot bounded below the assigned set keeps the project's first positions", async () => {
    readAgentContextSlotsFromOas.mockReturnValue([
      slot({ resolutionMode: "accumulate", maxItems: 2 }),
    ]);
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([
      ["c-workspace-voice", "assigned"],
      ["b-org-voice", "assigned"],
    ]);
  });

  it("one more slot place goes to the next scope in the chain", async () => {
    readAgentContextSlotsFromOas.mockReturnValue([
      slot({ resolutionMode: "accumulate", maxItems: 3 }),
    ]);
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate).map(([id]) => id)).toEqual([
      "c-workspace-voice",
      "b-org-voice",
      "a-user-voice",
    ]);
  });

  it("an override slot takes the first assignment of the narrowest scope", async () => {
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([["c-workspace-voice", "assigned"]]);
  });

  it("an artifact assigned at two scopes keeps its narrower place", async () => {
    stored.push(row("d-workspace-voice", "project", "project-p", 0));
    readAgentContextSlotsFromOas.mockReturnValue([
      slot({ resolutionMode: "accumulate", maxItems: 1 }),
    ]);
    const gate = await planAllocationForGate(gateFor("run-p", "project-p"));
    expect(allocated(gate)).toEqual([["d-workspace-voice", "assigned"]]);
  });
});
