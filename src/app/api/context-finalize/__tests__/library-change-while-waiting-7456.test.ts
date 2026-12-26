import { beforeEach, expect, it, vi } from "vitest";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { compareContextRefs, refTripleKey, type ContextCandidate } from "@/lib/artifacts/context-route-support";

vi.mock("server-only", () => ({}));

const actor = { principalId: "reader", organizationId: "org" };
const parentPackageName = "@example/notes-agent";
const base = { parentRunId: "run", parentPackageName, slotId: "notes" };
const extension = "@example/note-artifact";
const write = vi.fn();
let slot: AgentContextSlot;
let world: ContextCandidate[];
let projectId: string | undefined;
let assigned: string[];
let hidden: Set<string>;
let parked: { candidates: ContextCandidate[]; slotMeta: { slotId: string } };
let allocationToken: string;

vi.mock("@/lib/artifacts/context-route-io", () => ({
  deriveContextRouteContext: async () => ({
    actor, projectId,
    trustedPackageName: parentPackageName,
    trustedSlotPackageName: parentPackageName,
    run: {
      id: "run", orgId: "org", runBy: "reader",
      assignmentScopeSnapshot: {
        v: 1, orgId: "org", projectId: projectId ?? null, teamIds: [], originatingHumanUserId: "reader",
      },
    },
  }),
  readInstalledOasForPackage: async () => ({ metadata: { cinatra: { contextSlots: [slot] } } }),
  loadTrustedSlot: async () => slot,
  resolveCandidates: async (input: {
    actor: unknown; projectId?: string; slot: AgentContextSlot; applyMaxItems?: boolean;
  }) => {
    expect(input.actor).toBe(actor);
    const visible = world
      .filter((r) => !hidden.has(r.artifactId))
      .filter((r) => input.projectId === (r.sourceScope === "project" ? "project" : undefined))
      .sort(compareContextRefs);
    const pool = input.slot.resolutionMode === "override"
      ? visible.filter((r) => r.sourceScope === visible[0]?.sourceScope)
      : visible;
    return input.applyMaxItems === false ? pool : pool.slice(0, input.slot.maxItems);
  },
}));
vi.mock("@/lib/agent-assigned-context-store", () => ({
  readAssignedContextForAgentScope: async (_name: string, scope: { scopeKind: string }) =>
    scope.scopeKind === "workspace" ? assigned.map((artifactId) => ({ artifactId, slotId: "notes" })) : [],
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readLatestDurableHitlGateArtifact: async (id: string) => {
    expect(id).toBe("run");
    return { values: parked };
  },
}));
vi.mock("@/lib/artifacts/context-selection-finalize", async (original) => ({
  ...await original<typeof import("@/lib/artifacts/context-selection-finalize")>(),
  finalizeContextSelectionPinsAtomic: (...args: unknown[]) => write(...args),
}));

const { SelectionCoherenceError, MissingRepresentationError } =
  await import("@/lib/artifacts/context-selection-finalize");
const { __clearContextAllocationGateCache } = await import("@/lib/artifacts/context-allocation-gate");
const { POST: resolve } = await import("@/app/api/context-resolve/route");
const { POST: finalize } = await import("../route");

function note(artifactId: string, sourceScope: ContextCandidate["sourceScope"] = "team"): ContextCandidate {
  return {
    artifactId, extension, sourceScope, ownerId: "owner",
    representationRevisionId: artifactId + "-rev",
    semanticAssertionId: artifactId + "-sem",
  };
}
const a = note("a");
const b = note("b");
const c = note("c", "user");

beforeEach(() => {
  __clearContextAllocationGateCache();
  slot = {
    slotId: "notes", acceptedArtifactExtensions: [extension],
    selectionMode: "interactive", resolutionMode: "accumulate", minItems: 0, maxItems: 3,
  };
  world = [a, b];
  projectId = undefined;
  assigned = [];
  hidden = new Set();
  write.mockReset().mockImplementation((rows: unknown[]) => rows.map(() => ({ selectionWritten: true })));
});

function post(body: object) {
  return new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) });
}

async function pause() {
  const response = await resolve(post(base));
  expect(response.status).toBe(200);
  const screen = await response.json();
  allocationToken = screen.allocationToken;
  parked = { slotMeta: screen.slotMeta, candidates: screen.plannedRefs };
}

async function answer(selectedRefs: ContextCandidate[], extra: object = {}) {
  const response = await finalize(post({
    ...base, allocationToken, selectionMode: slot.selectionMode, onGone: "choose_again",
    userResponse: JSON.stringify({ slotId: slot.slotId, resolutionMode: slot.resolutionMode, selectedRefs }),
    ...extra,
  }));
  return { status: response.status, ...await response.json() };
}

async function bound(refs: ContextCandidate[]) {
  expect(await answer(refs)).toEqual({
    status: 200, outcome: "bound", wrote: refs.length > 0, candidates: [], selectedRefs: [],
    contextSlotBindings: [{ slotId: "notes", refs }],
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]![0]).toEqual(refs.map((ref) => expect.objectContaining({
    selection: expect.objectContaining({
      artifactId: ref.artifactId, representationRevisionId: ref.representationRevisionId,
      semanticAssertionId: ref.semanticAssertionId,
    }),
  })));
}

it("keeps the picks in order after an addition -7456", async () => {
  await pause();
  world.push(c);
  await bound([b, a]);
});

it("keeps a broader pick displaced from an override slot -7456", async () => {
  slot.resolutionMode = "override";
  slot.maxItems = 1;
  await pause();
  world.push(c);
  await bound([a]);
});

it("keeps an unbound pick in a project after its assignment changes -7456", async () => {
  projectId = "project";
  assigned = ["a"];
  world.push(note("p", "project"));
  await pause();
  const offered = parked.candidates[0]!;
  expect(offered.artifactId).toBe("a");
  assigned = [];
  await bound([offered]);
});

it("pins the offered version after an edit -7456", async () => {
  await pause();
  world = [{ ...a, representationRevisionId: "new", semanticAssertionId: "new-sem" }, b];
  await bound([a]);
});

it("asks again and accepts a pick from the second stored step -7456", async () => {
  await pause();
  world = [b, c];
  const again = await answer([a, b]);
  expect(again).toEqual({
    status: 200, outcome: "choose_again", wrote: false, contextSlotBindings: [],
    candidates: [c, b], selectedRefs: [b],
  });
  expect(write).not.toHaveBeenCalled();
  parked = { slotMeta: parked.slotMeta, candidates: again.candidates };
  await bound([b, c]);
});

it("keeps a displaced pick on the new list when another is gone -7456", async () => {
  slot.maxItems = 2;
  await pause();
  const d = note("d", "user");
  world = [b, c, d];
  expect(await answer([a, b])).toMatchObject({
    status: 200, outcome: "choose_again", candidates: [c, d, b], selectedRefs: [b],
  });
  expect(write).not.toHaveBeenCalled();
});

it("accepts a second offer when the original token matches again -7456", async () => {
  slot.maxItems = 2;
  await pause();
  world = [b, c];
  const again = await answer([a, b]);
  expect(again.candidates).toEqual([c, b]);
  parked = { slotMeta: parked.slotMeta, candidates: again.candidates };
  world = [a, b, { ...c, sourceScope: "workspace" }];
  await bound([c]);
});

it("keeps an empty answer after a change -7456", async () => {
  await pause();
  world.push(c);
  await bound([]);
});

it("refuses a new ref even if the request claims it was offered -7456", async () => {
  await pause();
  world.push(c);
  for (const extra of [{}, { candidates: [c], values: { ...parked, candidates: [c] } }]) {
    expect(await answer([c], extra)).toMatchObject({ status: 422, error: "ref_not_in_candidates" });
  }
  expect(await answer([{ ...a, semanticAssertionId: "never-offered" }])).toMatchObject({
    status: 422, error: "ref_not_in_candidates",
  });
  expect(write).not.toHaveBeenCalled();
});

it("refuses a stored step for another slot -7456", async () => {
  await pause();
  parked.slotMeta.slotId = "other";
  world.push(c);
  expect(await answer([a])).toMatchObject({ status: 409, error: "allocation_drift" });
  expect(write).not.toHaveBeenCalled();
});

it("omits a pick the actor can no longer read -7456", async () => {
  await pause();
  hidden.add("a");
  expect(await answer([a])).toMatchObject({
    status: 200, outcome: "choose_again", candidates: [b], selectedRefs: [],
  });
  expect(write).not.toHaveBeenCalled();
});

it("keeps the conflict without onGone -7456", async () => {
  await pause();
  world = [b];
  expect(await answer([a], { onGone: undefined })).toMatchObject({ status: 409, error: "allocation_drift" });
  expect(write).not.toHaveBeenCalled();
});

it("keeps the conflict for an autonomous slot -7456", async () => {
  slot.selectionMode = "autonomous";
  await pause();
  world.push(c);
  expect(await answer([a, b])).toMatchObject({ status: 409, error: "allocation_drift" });
  expect(write).not.toHaveBeenCalled();
});

it("leaves out the version the atomic write lost -7456", async () => {
  await pause();
  for (const error of [new SelectionCoherenceError("gone", "a"), new MissingRepresentationError("a-rev", "a")]) {
    write.mockImplementationOnce(() => { throw error; });
    expect(await answer([a, b])).toEqual({
      status: 200, outcome: "choose_again", wrote: false, contextSlotBindings: [],
      candidates: [b], selectedRefs: [b],
    });
  }
});

it("a refused version leaves the item's present version in the list -7456", async () => {
  await pause();
  const current = { ...a, representationRevisionId: "new", semanticAssertionId: "new-sem" };
  world = [current, b];
  for (const error of [
    new SelectionCoherenceError("gone", a.artifactId, refTripleKey(a)),
    new MissingRepresentationError(a.representationRevisionId, a.artifactId, refTripleKey(a)),
  ]) {
    write.mockImplementationOnce(() => { throw error; });
    expect(await answer([a, b])).toEqual({
      status: 200, outcome: "choose_again", wrote: false, contextSlotBindings: [],
      candidates: [current, b], selectedRefs: [b],
    });
  }
});

it("keeps the conflict when the write cannot name a pick -7456", async () => {
  await pause();
  write.mockImplementationOnce(() => { throw new SelectionCoherenceError("unknown"); });
  expect(await answer([a])).toMatchObject({ status: 409, error: "selection_incoherent" });
});
