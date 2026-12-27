import { beforeEach, expect, it, vi } from "vitest";
import type { AgentRunRecord } from "@cinatra-ai/agents/store";
import { parkRunOnHumanGate, type HumanGateArtifact } from "../../../../../packages/agents/src/human-gate-park";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import { refTripleKey, type ContextCandidate } from "@/lib/artifacts/context-route-support";

vi.mock("server-only", () => ({}));

const actor = { principalId: "reader", organizationId: "org" };
const parentPackageName = "@example/notes-agent";
const base = { parentRunId: "run", parentPackageName, slotId: "notes" };
const extension = "@example/note-artifact";
const write = vi.fn();
let slots: AgentContextSlot[];
let slot: AgentContextSlot;
let world: ContextCandidate[];
let hidden: string | undefined;
let parked: { candidates: ContextCandidate[]; slotMeta: { slotId: string } };
let allocationToken: string;
let taskId: string;
let durableTaskId: string | null;
let event: HumanGateArtifact | null;
let rowRenderer: string;
let rowSchema: Record<string, unknown> | undefined;

function contextSchema(pause: string, slotId = "notes") {
  return { "x-gate-of-context-step": { pause, slotId } };
}

vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  readLatestAgUiInterrupt: async () => event,
}));

vi.mock("@/lib/artifacts/context-route-io", () => ({
  deriveContextRouteContext: async () => ({
    actor,
    trustedPackageName: parentPackageName,
    trustedSlotPackageName: parentPackageName,
    run: {
      id: "run", a2aTaskId: taskId, orgId: "org", runBy: "reader",
      assignmentScopeSnapshot: {
        v: 1, orgId: "org", projectId: null, teamIds: [], originatingHumanUserId: "reader",
      },
    },
  }),
  readInstalledOasForPackage: async () => ({ metadata: { cinatra: { contextSlots: slots } } }),
  loadTrustedSlot: async (_name: string, id: string) => slots.find((s) => s.slotId === id),
  resolveCandidates: async (input: { actor: unknown; slot: AgentContextSlot }) => {
    expect(input.actor).toBe(actor);
    return world.filter((r) => r.artifactId !== hidden && input.slot.acceptedArtifactExtensions.includes(r.extension));
  },
}));
vi.mock("@/lib/agent-assigned-context-store", () => ({ readAssignedContextForAgentScope: async () => [] }));
vi.mock("@cinatra-ai/agents/store", () => ({
  readLatestDurableHitlGateArtifact: async (id: string) => {
    expect(id).toBe("run");
    return durableTaskId && {
      reviewTaskId: `wayflow-${durableTaskId}`, xRenderer: rowRenderer, values: parked,
      inputSchema: rowSchema ?? contextSchema(`wayflow-${durableTaskId}`),
    };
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
const { deriveRunHitlContext } = await import("@cinatra-ai/agents/hitl-context");

function currentPage() {
  return deriveRunHitlContext({
    id: "run", a2aTaskId: taskId, status: "pending_approval", inputParams: {},
  } as AgentRunRecord);
}

async function shown() {
  return (await currentPage())?.currentValues.candidates;
}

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
const newA = { ...a, representationRevisionId: "a2" };
const newB = { ...b, representationRevisionId: "b2" };

beforeEach(() => {
  __clearContextAllocationGateCache();
  slot = {
    slotId: "notes", acceptedArtifactExtensions: [extension],
    selectionMode: "interactive", resolutionMode: "accumulate", minItems: 0, maxItems: 3,
  };
  taskId = "first";
  durableTaskId = taskId;
  event = null;
  rowRenderer = "context";
  rowSchema = undefined;
  world = [a, b];
  slots = [slot];
  hidden = undefined;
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
  // red-first-expect: expected the offered versions to bind
  expect(await answer(refs), "expected the offered versions to bind").toEqual({
    status: 200, outcome: "bound", wrote: refs.length > 0, candidates: [], selectedRefs: [],
    contextSlotBindings: [{ slotId: "notes", refs }],
  });
  expect(write).toHaveBeenCalledTimes(1);
  const rows = write.mock.calls[0]![0] as { selection: ContextCandidate }[];
  expect(rows.map(({ selection }) => refTripleKey(selection))).toEqual(refs.map(refTripleKey));
}

async function again(picks: ContextCandidate[], candidates: ContextCandidate[], selectedRefs: ContextCandidate[] = []) {
  // red-first-expect: expected a fresh list
  expect(await answer(picks), "expected a fresh list").toEqual({
    status: 200, outcome: "choose_again", wrote: false, contextSlotBindings: [], candidates, selectedRefs,
  });
  expect(write).not.toHaveBeenCalled();
  parked = { ...parked, candidates };
}

const cases = ["none", "approval", "other slot", "same slot", "unmarked context"].flatMap((before) => [
  { before, row: "context", pick: newA, page: "context", status: 200 },
  { before, row: "context", pick: a, page: "context", status: 422 },
  { before, row: "context", pick: c, page: "context", status: 422 },
  { before, row: "approval", pick: newA, page: "approval", status: 409 },
  { before, row: "approval", pick: a, page: "approval", status: 409 },
  { before, row: "approval", pick: c, page: "approval", status: 409 },
]);

it.each(cases)("$before before $row, answer $pick.representationRevisionId -7456", async ({
  before, row, pick, page, status,
}) => {
  world = [newA];
  await pause();
  if (before === "approval") {
    event = { reviewTaskId: "wayflow-old", schema: {}, xRenderer: "approval", values: { approve: true } };
  } else if (before !== "none") {
    const slotId = before === "other slot" ? "extras" : "notes";
    event = {
      reviewTaskId: "wayflow-old", xRenderer: "context",
      schema: before === "unmarked context" ? {} : contextSchema("wayflow-old", slotId),
      values: { slotMeta: { slotId }, candidates: [a] },
    };
  }
  rowRenderer = row;
  if (row === "approval") {
    rowSchema = {};
    parked = { ...parked, candidates: [newA, a] };
  }
  expect(await currentPage(), "expected the current row on the page").toMatchObject({
    reviewTaskId: "wayflow-first", xRenderer: page, currentValues: parked,
  });
  if (status === 200) return bound([pick]);
  expect(await answer([pick])).toMatchObject({
    status, error: status === 422 ? "ref_not_in_candidates" : "offer_unavailable",
  });
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { pause: "wayflow-old", slotId: "notes" },
  { pause: "wayflow-first", slotId: "extras" },
])("refuses a mark for $pause and $slotId -7456", async ({ pause: id, slotId }) => {
  await pause();
  rowSchema = contextSchema(id, slotId);
  expect(await answer([a])).toMatchObject({ status: 409, error: "offer_unavailable" });
  expect(write).not.toHaveBeenCalled();
});

it("keeps a review ahead of an ordinary row but yields to a context row -7456", async () => {
  await pause();
  event = { reviewTaskId: "review-a", schema: {}, xRenderer: "review", values: {} };
  rowRenderer = "approval";
  rowSchema = {};
  expect(await currentPage()).toMatchObject({ reviewTaskId: "review-a", xRenderer: "review" });
  expect(await answer([a])).toMatchObject({ status: 409, error: "offer_unavailable" });
  expect(write).not.toHaveBeenCalled();
  rowRenderer = "context";
  rowSchema = contextSchema("wayflow-first");
  expect(await shown()).toEqual([a, b]);
  await bound([a]);
});

it.each([
  { id: "wayflow-old", renderer: "context", keep: false },
  { id: "wayflow-old", renderer: "approval", keep: false },
  { id: "", renderer: "approval", keep: false },
  { id: "review-a", renderer: "review", keep: true },
  { id: "wayflow-first#2", renderer: "review", keep: true },
  { id: "wayflow-old#2", renderer: "review", keep: false },
  { id: "setup-run", renderer: "setup", keep: true },
])("$renderer event '$id' without a current row -7456", async ({ id, renderer, keep }) => {
  await pause();
  durableTaskId = null;
  event = { reviewTaskId: id, schema: {}, xRenderer: renderer, values: parked };
  const page = await currentPage();
  expect(page, "expected the current gate identity").toMatchObject({
    reviewTaskId: keep ? id : "wayflow-first", xRenderer: keep ? renderer : "",
  });
  expect(page?.currentValues).toEqual(keep ? parked : {});
  expect(await answer([a]), "expected no usable offer").toMatchObject({ status: 409, error: "offer_unavailable" });
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { name: "without candidates", candidates: undefined },
  { name: "with a candidate that has no version", candidates: [{ ...a, representationRevisionId: "" }] },
])("refuses a stored list $name -7456", async ({ candidates }) => {
  await pause();
  parked = { ...parked, candidates: candidates as ContextCandidate[] };
  expect(await answer([a]), "expected no usable offer").toMatchObject({ status: 409, error: "offer_unavailable" });
  expect(write).not.toHaveBeenCalled();
});

it("pins the offered version after an edit -7456", async () => {
  await pause();
  world = [newA, b];
  await bound([a]);
});

it("keeps the picks in order after an addition -7456", async () => {
  await pause();
  world.push(c);
  await bound([b, a]);
});

it("reserves the edited item for the first slot -7456", async () => {
  slot.maxItems = 1;
  slots.push({ ...slot, slotId: "extras" });
  await pause();
  world = [newA, b];
  await bound([a]);
  const second = await resolve(post({ ...base, slotId: "extras" }));
  expect((await second.json()).plannedRefs).toEqual([b]);
});

it("offers only the new version after a removal and an edit -7456", async () => {
  await pause();
  world = [newB];
  await again([a, b], [newB]);
  taskId = "second";
  durableTaskId = taskId;
  await bound([newB]);
});

it("keeps the unchanged pick after a removal -7456", async () => {
  await pause();
  world = [b];
  await again([a, b], [b], [b]);
});

it.each(["accumulate", "override"] as const)("drops a displaced pick in %s -7456", async (mode) => {
  slot.resolutionMode = mode;
  slot.maxItems = 1;
  await pause();
  world.push(c);
  await again([a], [c]);
});

it("drops a pick the reader lost access to -7456", async () => {
  await pause();
  hidden = "a";
  await again([a], [b]);
});

it("refuses a pick missing from the second list when the original allocation returns -7456", async () => {
  slot.maxItems = 2;
  await pause();
  world = [b, c];
  await again([a, b], [c, b], [b]);
  world = [a, b];
  expect(await answer([a])).toMatchObject({ status: 422, error: "ref_not_in_candidates" });
  expect(write).not.toHaveBeenCalled();
  await bound([b]);
});

it("checks the list the page shows when the second durable write fails -7456", async () => {
  await pause();
  world.push(c);
  taskId = "second";
  const persistArtifact = vi.fn(async () => { throw new Error("store unavailable"); });
  const result = await parkRunOnHumanGate({
    runId: "run", gateLabel: "notes", alreadyParked: false,
    buildArtifact: async () => ({
      reviewTaskId: "wayflow-second", schema: contextSchema("wayflow-second"), xRenderer: "context",
      values: { slotMeta: parked.slotMeta, candidates: [b, c] },
    }),
    emitInterrupt: (artifact) => { event = artifact; },
    readBackGate: async () => event,
    persistArtifact,
    parkRun: async () => {},
    failRun: async (error) => { throw new Error(error); },
  });
  expect(result.outcome).toBe("parked");
  expect(persistArtifact).toHaveBeenCalledOnce();
  expect(await shown()).toEqual([b, c]);
  expect(await answer([a])).toMatchObject({ status: 422, error: "ref_not_in_candidates" });
  expect(write).not.toHaveBeenCalled();
  await bound([c]);
});

it("uses only the answered pause's row after the interrupt expires -7456", async () => {
  await pause();
  taskId = "second";
  expect(await answer([a])).toMatchObject({ status: 409, error: "offer_unavailable" });
  expect(write).not.toHaveBeenCalled();
  expect(await shown()).toBeUndefined();
  durableTaskId = taskId;
  expect(await shown()).toEqual([a, b]);
  await bound([a]);
});

it.each([
  { name: "current id with a row", reviewTaskId: "wayflow-second", stored: true },
  { name: "older id with a row", reviewTaskId: "wayflow-first", stored: true },
  { name: "older id without a row", reviewTaskId: "wayflow-first", stored: false },
  { name: "missing id with a row", reviewTaskId: "", stored: true },
  { name: "missing id without a row", reviewTaskId: "", stored: false },
])("$name -7456", async ({ reviewTaskId, stored }) => {
  await pause();
  event = {
    reviewTaskId, schema: contextSchema(reviewTaskId || "wayflow-first"), xRenderer: "context",
    values: { ...parked, candidates: [a] },
  };
  taskId = "second";
  durableTaskId = stored ? taskId : null;
  parked = { ...parked, candidates: [b] };
  if (reviewTaskId === "wayflow-second") {
    expect(await shown()).toEqual([a]);
    await bound([a]);
  } else if (stored) {
    expect(await shown()).toEqual([b]);
    expect(await answer([a])).toMatchObject({ status: 422, error: "ref_not_in_candidates" });
    await bound([b]);
  } else {
    expect(await shown()).toBeUndefined();
    expect(await answer([a])).toMatchObject({ status: 409, error: "offer_unavailable" });
    expect(write).not.toHaveBeenCalled();
  }
});

it("asks again with the same item under its newly accepted extension -7456", async () => {
  const other = { ...a, extension: "@example/other-artifact", semanticAssertionId: "other-sem" };
  world = [a, other];
  await pause();
  expect(parked.candidates).toEqual([a]);
  slot.acceptedArtifactExtensions = [other.extension];
  await again([a], [other]);
});

it("refuses an answer without a stored list even without drift -7456", async () => {
  await pause();
  durableTaskId = null;
  expect(await answer([a])).toMatchObject({ status: 409, error: "offer_unavailable" });
  expect(write).not.toHaveBeenCalled();
});

it.each([
  { name: "loses the only required pick", min: 1, offered: [a], picks: [a], fresh: [], ticks: [] },
  { name: "keeps one of two required picks", min: 2, offered: [a, b], picks: [a], fresh: [a, b], ticks: [a] },
  { name: "replaces a lost required pick", min: 2, offered: [a, b], picks: [a, b], fresh: [c, b], ticks: [b] },
])("$name -7456", async ({ min, offered, picks, fresh, ticks }) => {
  slot.minItems = min;
  world = offered;
  await pause();
  world = fresh;
  await again(picks, fresh, ticks);
});

it.each([
  { name: "still empty", added: [] },
  { name: "new item available", added: [b] },
])("refreshes an empty required list when $name -7456", async ({ added }) => {
  slot.minItems = 1;
  world = [a];
  await pause();
  world = [];
  await again([a], []);
  taskId = "second";
  durableTaskId = taskId;
  world = added;
  await again([], added);
  if (added.length) {
    taskId = "third";
    durableTaskId = taskId;
    await bound(added);
  }
});

// red-first-pin: refuses 'an empty answer without onGone' -7456
// red-first-pin: refuses 'an empty autonomous answer' -7456
// red-first-pin: refuses 'an unoffered pick below the minimum' -7456
it.each([
  { name: "an empty answer without onGone", min: 1, picks: [], extra: { onGone: undefined }, autonomous: false },
  { name: "an empty autonomous answer", min: 1, picks: [], extra: {}, autonomous: true },
  { name: "an unoffered pick below the minimum", min: 2, picks: [c], extra: {}, autonomous: false },
])("refuses $name -7456", async ({ min, picks, extra, autonomous }) => {
  slot.minItems = min;
  if (autonomous) slot.selectionMode = "autonomous";
  await pause();
  expect(await answer(picks, extra)).toMatchObject({
    status: 422, error: picks.length ? "ref_not_in_candidates" : "below_min_items",
  });
  expect(write).not.toHaveBeenCalled();
});

it("refreshes an empty list after the write refuses the only required version -7456", async () => {
  slot.minItems = 1;
  world = [a];
  await pause();
  write.mockImplementationOnce(() => { throw new SelectionCoherenceError("gone", refTripleKey(a)); });
  expect(await answer([a]), "expected an empty list after the refused write").toEqual({
    status: 200, outcome: "choose_again", wrote: false, contextSlotBindings: [], candidates: [], selectedRefs: [],
  });
  expect(write).toHaveBeenCalledOnce();
  write.mockClear();
  taskId = "second";
  durableTaskId = taskId;
  parked.candidates = [];
  world = [b];
  await again([], [b]);
});

it("binds an empty answer to an empty optional list -7456", async () => {
  world = [];
  await pause();
  expect(parked.candidates).toEqual([]);
  await bound([]);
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
  rowSchema = contextSchema("wayflow-first", "other");
  parked.slotMeta.slotId = "other";
  world.push(c);
  expect(await answer([a])).toMatchObject({ status: 409, error: "offer_unavailable" });
  expect(write).not.toHaveBeenCalled();
});

// red-first-pin: keeps the conflict without onGone -7456
it("keeps the conflict without onGone -7456", async () => {
  await pause();
  world = [b];
  expect(await answer([a], { onGone: undefined })).toMatchObject({ status: 409, error: "allocation_drift" });
  expect(write).not.toHaveBeenCalled();
});

// red-first-pin: keeps the conflict for an autonomous slot -7456
it("keeps the conflict for an autonomous slot -7456", async () => {
  slot.selectionMode = "autonomous";
  await pause();
  world.push(c);
  expect(await answer([a, b])).toMatchObject({ status: 409, error: "allocation_drift" });
  expect(write).not.toHaveBeenCalled();
});

it("omits the refused version from the list and ticks -7456", async () => {
  await pause();
  for (const Failure of [SelectionCoherenceError, MissingRepresentationError]) {
    write.mockImplementationOnce(() => { throw new Failure("a-rev", refTripleKey(a)); });
    expect(await answer([a, b])).toMatchObject({
      status: 200, outcome: "choose_again", wrote: false, candidates: [b], selectedRefs: [b],
    });
  }
});

it("plans again when the write names only the first of two lost versions -7456", async () => {
  await pause();
  write.mockImplementationOnce(() => {
    world = [newA, newB];
    throw new SelectionCoherenceError("gone", refTripleKey(a));
  });
  expect(await answer([a, b])).toEqual({
    status: 200, outcome: "choose_again", wrote: false, contextSlotBindings: [],
    candidates: [newA, newB], selectedRefs: [],
  });
  expect(write).toHaveBeenCalledOnce();
});

// red-first-pin: keeps the conflict when the write cannot name a pick -7456
it("keeps the conflict when the write cannot name a pick -7456", async () => {
  await pause();
  write.mockImplementationOnce(() => { throw new SelectionCoherenceError("unknown"); });
  expect(await answer([a])).toMatchObject({ status: 409, error: "selection_incoherent" });
});
