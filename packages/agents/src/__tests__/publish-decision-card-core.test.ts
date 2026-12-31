// cinatra#4150 part 7a-1a: the publish card's ONE authorized read.
//
// What is pinned here is what the card may draw for one reader, and nothing the card decides itself:
//   - the run access door runs first, and every refusal is the same silence ("none");
//   - the state comes from the run's NEWEST decision: parked = pending, released = approved, declined, expired;
//     a decision the run left another way (run_ended) and a run with no decision draw nothing;
//   - the rows are the pack's declared rows (7-0) over the values the stop surfaced, label over value, in the
//     declared order; a row whose value is missing or not a plain value is dropped, never shown as an identifier;
//   - "may decide" is the SAME access check Publish and Do not publish run, asked without deciding;
//   - a settled card names the person who decided (approved, declined) and an expired one names no one; a settled row
//     with no recorded decider, or a decider name that cannot be read, draws nothing rather than an anonymous card.
import { declaredPublishRowsFor } from "../publish-decision-card";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-publish-card-core";

const storeMock = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentTemplateById: vi.fn(),
}));
vi.mock("../store", () => storeMock);

const decisions = vi.hoisted(() => ({
  readLatestDecisionForRun: vi.fn(),
  readAllowedRunEnd: vi.fn(),
}));
vi.mock("../publish-decision-store", () => decisions);

// cinatra#7468: which revision each item is shown at has its own suite (publish-item-versions.test.ts).
const shownItems = vi.hoisted(() => ({ readShownItemVersionsFor: vi.fn() }));
vi.mock("../publish-item-versions", () => shownItems);

const access = vi.hoisted(() => ({
  PUBLISH_DECISION_ITEMS_NOT_SHOWN: "publish_decision_items_not_shown",
  PUBLISH_REVIEW_NOT_APPROVED: "publish_review_not_approved",
  enforcePublishDecisionAccess: vi.fn(),
  releasedPublishAwaitsResume: vi.fn(),
  widgetReaderMayDecidePublish: vi.fn(),
  approvePublishDecision: vi.fn(),
  declinePublishDecision: vi.fn(),
  approvePublishDecisionAsWidgetReader: vi.fn(),
  declinePublishDecisionAsWidgetReader: vi.fn(),
}));
vi.mock("../publish-decision-actions", () => access);

const names = vi.hoisted(() => ({ readDeciderName: vi.fn() }));
vi.mock("@/lib/lifecycle/lifecycle-settled-outcome", () => names);

const proven = vi.hoisted(() => ({ readProvenPublishDecisionSubject: vi.fn() }));
vi.mock("../publish-decision-island-subject", () => proven);
const pinned = vi.hoisted(() => ({ readPinnedTargetHeaders: vi.fn() }));
vi.mock("@/lib/lifecycle/lifecycle-target-headers", () => pinned);

import * as core from "../publish-decision-card-core";
import {
  publishDecisionCardStateForRun,
  publishDecisionCardStateForWidgetRun,
  readPublishStepWait,
  resolvePublishDecisionCardStateForActor,
} from "../publish-decision-card-core";
import {
  decodeLifecycleGateRef,
  decodePublishDecisionIslandRef,
  encodePublishDecisionIslandRef,
  publishItemVersionsKey,
} from "@/lib/lifecycle/lifecycle-card-ref";

const WHO = {
  actor: { actorType: "human" as const, source: "ui" as const, userId: "user-a" },
  roleHints: { orgRole: "member" as const, actorOrganizationId: "org-1" },
};
const RUN = { id: "run-1", templateId: "tmpl-1", orgId: "org-1", runBy: "user-a", status: "pending_approval" };

function decision(overrides: Record<string, unknown> = {}) {
  return {
    id: "d1",
    runId: "run-1",
    nodeId: "post",
    status: "parked",
    declaredRows: TEMPLATE.publishRows.post,
    surfacedValues: { title: "Autumn launch", channel: "Blog", secretId: "row-77" },
    decidedBy: null,
    decisionNote: null,
    ...overrides,
  };
}

const TEMPLATE = {
  id: "tmpl-1",
  name: "Launch writer",
  publishRows: { post: [{ label: "Title", input: "title" }, { label: "Where", input: "channel" }] },
};

type Run = Parameters<typeof publishDecisionCardStateForRun>[0];
const read = () => publishDecisionCardStateForRun(RUN as unknown as Run, WHO);

beforeEach(() => {
  vi.resetAllMocks();
  storeMock.readAgentRunById.mockResolvedValue(RUN);
  storeMock.readAgentTemplateById.mockResolvedValue(TEMPLATE);
  shownItems.readShownItemVersionsFor.mockResolvedValue({});
  decisions.readLatestDecisionForRun.mockResolvedValue(decision());
  access.enforcePublishDecisionAccess.mockResolvedValue({ run: RUN, deciderId: "user-a", authority: {} });
  access.releasedPublishAwaitsResume.mockResolvedValue(false);
  decisions.readAllowedRunEnd.mockResolvedValue("other");
  names.readDeciderName.mockResolvedValue("Dana Okafor");
});

describe("which card a run shows", () => {
  it("a parked decision is PENDING, with the agent's name and its declared rows in order", async () => {
    expect(await read()).toEqual({
      state: "pending",
      runId: "run-1",
      agentName: "Launch writer",
      rows: [
        { label: "Title", value: "Autumn launch" },
        { label: "Where", value: "Blog" },
      ],
      decisionId: "d1",
      mayDecide: true,
    });
    expect(decisions.readLatestDecisionForRun).toHaveBeenCalledWith("run-1");
  });

  it("may decide is the decide access check, asked for this reader without deciding", async () => {
    access.enforcePublishDecisionAccess.mockRejectedValue(new Error("Forbidden"));
    const state = await read();
    expect(state).toMatchObject({ state: "pending", mayDecide: false });
    expect(access.enforcePublishDecisionAccess).toHaveBeenCalledWith({
      runId: "run-1",
      actorContext: WHO.actor,
      roleHints: WHO.roleHints,
    });
  });

  it("the site widget's card asks the widget reader's rights, never the decide check", async () => {
    const widget = { ...WHO, actor: { actorType: "human" as const, source: "a2a" as const, userId: "user-a" } };
    for (const answer of [true, false]) {
      access.widgetReaderMayDecidePublish.mockResolvedValueOnce(answer);
      const state = await publishDecisionCardStateForWidgetRun(RUN as unknown as Run, widget);
      expect(state).toMatchObject({ state: "pending", mayDecide: answer });
    }
    expect(access.widgetReaderMayDecidePublish).toHaveBeenCalledWith({
      runId: "run-1",
      actorContext: widget.actor,
      roleHints: widget.roleHints,
    });
    expect(access.enforcePublishDecisionAccess).not.toHaveBeenCalled();
  });

  it("a released decision is APPROVED and names the person who decided", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", decidedBy: "user-b" }));
    expect(await read()).toMatchObject({ state: "approved", deciderName: "Dana Okafor" });
    expect(names.readDeciderName).toHaveBeenCalledWith("user-b");
    expect(access.enforcePublishDecisionAccess).not.toHaveBeenCalled();
  });

  const readReleased = (status: string) => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", decidedBy: "user-b" }));
    return publishDecisionCardStateForRun({ ...RUN, status } as unknown as Run, WHO);
  };

  it.each(["stopped", "failed"])("a %s run that ended after Allow with nothing sent marks the approved card runEnded", async (status) => {
    decisions.readAllowedRunEnd.mockResolvedValue("ended_unchanged");
    expect(await readReleased(status)).toMatchObject({ state: "approved", runEnded: true });
    expect(decisions.readAllowedRunEnd).toHaveBeenCalledWith(RUN.id, "d1");
  });

  // red-first-pin: a run that started a publishing call, or that a retry took up again, keeps the usual approved card
  it("a run that started a publishing call, or that a retry took up again, keeps the usual approved card", async () => {
    // The run object still says "failed": it was read before the retry. The one reading of the attempt decides.
    decisions.readAllowedRunEnd.mockResolvedValue("other");
    const card = await readReleased("failed");
    expect(card.state).toBe("approved");
    expect(card).not.toHaveProperty("runEnded");
  });

  it.each(["running", "pending_approval", "queued"])("a run read as %s that has failed since says that it ended", async (status) => {
    // The run was read before it failed: how it stands comes from the one reading, never from the earlier status.
    decisions.readAllowedRunEnd.mockResolvedValue("ended_unchanged");
    access.releasedPublishAwaitsResume.mockResolvedValue(status === "pending_approval");
    expect(await readReleased(status)).toMatchObject({ state: "approved", runEnded: true });
  });

  it.each(["running", "completed"])("a %s run is read too, and keeps the usual approved card", async (status) => {
    decisions.readAllowedRunEnd.mockResolvedValue("other");
    const card = await readReleased(status);
    expect(card.state).toBe("approved");
    expect(card).not.toHaveProperty("runEnded");
    expect(decisions.readAllowedRunEnd).toHaveBeenCalledWith(RUN.id, "d1");
  });

  it("a decision whose attempt a retry ended draws no card", async () => {
    decisions.readAllowedRunEnd.mockResolvedValue(null);
    expect(await readReleased("failed")).toBe(core.PUBLISH_DECISION_CARD_NONE);
  });

  it("a fault reading how the run ended draws no card", async () => {
    decisions.readAllowedRunEnd.mockRejectedValue(new Error("read failed"));
    expect(await readReleased("failed")).toBe(core.PUBLISH_DECISION_CARD_NONE);
  });

  // An Allow whose resume did not complete leaves a released decision on a run that still waits at its gate. That run is
  // not approved and going on: the card keeps Allow (and only Allow), so the run is never left with no way forward.
  it("a released decision whose run still waits at its gate keeps Allow open on that decision, and draws no Approved", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", decidedBy: "user-b", gateTaskId: "task-1" }));
    access.releasedPublishAwaitsResume.mockResolvedValue(true);
    expect(await read()).toMatchObject({ state: "pending", decisionId: "d1", mayDecide: true, resumeOnly: true });
    expect(access.releasedPublishAwaitsResume).toHaveBeenCalledWith(RUN, expect.objectContaining({ id: "d1", status: "released" }));
    access.releasedPublishAwaitsResume.mockResolvedValue(false);
    expect(await read()).toMatchObject({ state: "approved", deciderName: "Dana Okafor" });
  });

  // Whether the run still waits at the released decision's pause is read from the run row; a read that faults has not
  // shown that the run went on, so it draws no card rather than a settled Approved over a run that may still wait.
  it("a released decision whose waiting check faults draws no card, never Approved", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", decidedBy: "user-b", gateTaskId: "task-1" }));
    access.releasedPublishAwaitsResume.mockRejectedValue(new Error("read failed"));
    expect(await read()).toEqual({ state: "none" });
    expect(names.readDeciderName).not.toHaveBeenCalled();
  });

  it("a declined decision names the person and carries the reason that was written", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(
      decision({ status: "declined", decidedBy: "user-b", decisionNote: "Not ready yet." }),
    );
    expect(await read()).toMatchObject({ state: "declined", deciderName: "Dana Okafor", reason: "Not ready yet." });
  });

  it("a declined decision with no note carries no reason, and an unnamed person is null", async () => {
    names.readDeciderName.mockResolvedValue(undefined);
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "declined", decidedBy: "user-b" }));
    expect(await read()).toMatchObject({ state: "declined", deciderName: null, reason: null });
  });

  it("a settled decision with no recorded decider draws nothing, never an anonymous card", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", decidedBy: null }));
    expect(await read()).toEqual({ state: "none" });
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "declined", decidedBy: "", decisionNote: "No." }));
    expect(await read()).toEqual({ state: "none" });
    expect(names.readDeciderName).not.toHaveBeenCalled();
  });

  it("a decider name that cannot be read draws nothing, not a card with its reason", async () => {
    names.readDeciderName.mockRejectedValue(new Error("db down"));
    decisions.readLatestDecisionForRun.mockResolvedValue(
      decision({ status: "declined", decidedBy: "user-b", decisionNote: "Not ready yet." }),
    );
    expect(await read()).toEqual({ state: "none" });
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", decidedBy: "user-b" }));
    expect(await read()).toEqual({ state: "none" });
  });

  it("an expired decision names no one", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "expired" }));
    const state = await read();
    expect(state.state).toBe("expired");
    expect(state).not.toHaveProperty("deciderName");
    expect(names.readDeciderName).not.toHaveBeenCalled();
  });

  it("a decision the run left another way (run_ended), and a run with no decision, draw nothing", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "run_ended" }));
    expect(await read()).toEqual({ state: "none" });
    decisions.readLatestDecisionForRun.mockResolvedValue(null);
    expect(await read()).toEqual({ state: "none" });
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "some_future_status" }));
    expect(await read()).toEqual({ state: "none" });
  });

  it("a parked decision of a run that has ENDED is no open card: the run is parked at no gate", async () => {
    for (const status of ["stopped", "completed", "failed"]) {
      const ended = { ...RUN, status } as unknown as Run;
      expect(await publishDecisionCardStateForRun(ended, WHO), status).toEqual({ state: "none" });
      expect(await publishDecisionCardStateForWidgetRun(ended, WHO), status).toEqual({ state: "none" });
    }
    // A held or working run keeps its open card.
    for (const status of ["pending_approval", "running"]) {
      const held = { ...RUN, status } as unknown as Run;
      expect((await publishDecisionCardStateForRun(held, WHO)).state, status).toBe("pending");
    }
    // A settled decision still shows its outcome on an ended run.
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "expired" }));
    expect((await publishDecisionCardStateForRun({ ...RUN, status: "stopped" } as unknown as Run, WHO)).state).toBe("expired");
  });

  it("a parked decision of a run NOT held at its gate (a retry back in pending_input or queued) is no open card", async () => {
    // A failed attempt's row left parked must not read as the open stop of the run's next attempt.
    for (const status of ["pending_input", "queued", "some_future_status", undefined]) {
      const notHeld = { ...RUN, status } as unknown as Run;
      expect(await publishDecisionCardStateForRun(notHeld, WHO), String(status)).toEqual({ state: "none" });
      expect(await publishDecisionCardStateForWidgetRun(notHeld, WHO), String(status)).toEqual({ state: "none" });
    }
    expect(access.enforcePublishDecisionAccess).not.toHaveBeenCalled();
    expect(access.widgetReaderMayDecidePublish).not.toHaveBeenCalled();
  });

  it("an unreadable decision or template draws nothing rather than half a card", async () => {
    decisions.readLatestDecisionForRun.mockRejectedValue(new Error("malformed"));
    expect(await read()).toEqual({ state: "none" });
    decisions.readLatestDecisionForRun.mockResolvedValue(decision());
    storeMock.readAgentTemplateById.mockRejectedValue(new Error("db down"));
    expect(await read()).toEqual({ state: "none" });
    storeMock.readAgentTemplateById.mockResolvedValue(null);
    expect(await read()).toEqual({ state: "none" });
  });
});

describe("the rows are the pack's words over the surfaced values", () => {
  it("drops a row whose value is missing or not a plain value, and shows no undeclared value", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      declaredRows: [
        { label: "Title", input: "title" },
        { label: "Missing", input: "absent" },
        { label: "Nested", input: "nested" },
      ],
      surfacedValues: { title: "Autumn launch", nested: { id: "x" }, secretId: "row-77" },
    }));
    const state = await read();
    expect(state).toMatchObject({ rows: [{ label: "Title", value: "Autumn launch" }] });
    expect(JSON.stringify(state)).not.toContain("row-77");
  });

  it("numbers and booleans read as text; an empty string is dropped", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      declaredRows: [{ label: "Count", input: "n" }, { label: "Live", input: "live" }, { label: "Blank", input: "b" }],
      surfacedValues: { n: 3, live: true, b: "  " },
    }));
    expect(await read()).toMatchObject({
      rows: [
        { label: "Count", value: "3" },
        { label: "Live", value: "true" },
      ],
    });
  });

  it("a number that is not finite is dropped", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      declaredRows: [{ label: "A", input: "a" }, { label: "B", input: "b" }, { label: "C", input: "c" }],
      surfacedValues: { a: Number.NaN, b: Number.POSITIVE_INFINITY, c: 0 },
    }));
    expect(await read()).toMatchObject({ rows: [{ label: "C", value: "0" }] });
  });

  it("a step that declares no rows, or a template with no declaration, shows the card with no rows", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: [] }));
    storeMock.readAgentTemplateById.mockResolvedValue({ ...TEMPLATE, publishRows: null });
    expect(await read()).toMatchObject({ state: "pending", rows: [] });
    storeMock.readAgentTemplateById.mockResolvedValue({ ...TEMPLATE, publishRows: { other: TEMPLATE.publishRows.post } });
    expect(await read()).toMatchObject({ state: "pending", rows: [] });
  });

  it("a declared list row reads the surfaced records into the card (W4)", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      declaredRows: [
        { label: "Title", input: "title" },
        { kind: "list", label: "Recipients", input: "people", columns: [{ label: "Name", field: "name" }] },
      ],
      surfacedValues: { title: "Autumn launch", people: [{ name: "Ada", id: "row-77" }, { name: "Bo" }] },
    }));
    const state = await read();
    expect(state).toMatchObject({
      rows: [
        { label: "Title", value: "Autumn launch" },
        { kind: "list", label: "Recipients", columns: ["Name"], items: [["Ada"], ["Bo"]], total: 2 },
      ],
    });
    expect(JSON.stringify(state)).not.toContain("row-77");
  });

  it("a node id that names an Object.prototype member reads as no declaration", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ nodeId: "constructor", declaredRows: declaredPublishRowsFor(TEMPLATE.publishRows, "constructor") }));
    expect(await read()).toMatchObject({ state: "pending", rows: [] });
  });
});

describe("the access door runs first", () => {
  it("reads the run through the door with the reader's own actor and role hints", async () => {
    const state = await resolvePublishDecisionCardStateForActor({ runId: "run-1", who: WHO });
    expect(state.state).toBe("pending");
    expect(storeMock.readAgentRunById).toHaveBeenCalledWith("run-1", WHO.actor, WHO.roleHints);
  });

  it("a run the reader may not read, a refused read and an empty id are the same silence", async () => {
    storeMock.readAgentRunById.mockResolvedValue(null);
    expect(await resolvePublishDecisionCardStateForActor({ runId: "run-1", who: WHO })).toEqual({ state: "none" });
    storeMock.readAgentRunById.mockRejectedValue(new Error("Forbidden"));
    expect(await resolvePublishDecisionCardStateForActor({ runId: "run-1", who: WHO })).toEqual({ state: "none" });
    expect(await resolvePublishDecisionCardStateForActor({ runId: "", who: WHO })).toEqual({ state: "none" });
    expect(decisions.readLatestDecisionForRun).not.toHaveBeenCalled();
    expect(storeMock.readAgentTemplateById).not.toHaveBeenCalled();
    expect(names.readDeciderName).not.toHaveBeenCalled();
    expect(access.enforcePublishDecisionAccess).not.toHaveBeenCalled();
  });

  it("the run read comes before every other read", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ status: "released", decidedBy: "user-b" }));
    await resolvePublishDecisionCardStateForActor({ runId: "run-1", who: WHO });
    const door = storeMock.readAgentRunById.mock.invocationCallOrder[0];
    for (const later of [decisions.readLatestDecisionForRun, storeMock.readAgentTemplateById, names.readDeciderName]) {
      expect(later.mock.invocationCallOrder[0]).toBeGreaterThan(door);
    }
  });
});

// C1b: an artifacts row carries the island ref for THIS row of THIS decision, never a target id; a surfaced value that is
// not a target list draws the row's "could not be shown" reading (ref null), never a silent drop. Red at C1's head
// 2ea9dbd1, where the card core drops every artifacts row.
describe("the artifacts row (C1b)", () => {
  const TARGETS = [{ artifactId: "art-1", representationRevisionId: "rev-1" }];
  const WITH_ARTIFACTS = {
    ...TEMPLATE,
    publishRows: { post: [{ label: "Title", input: "title" }, { kind: "artifacts", label: "Proposed page", input: "page" }] },
  };

  beforeEach(() => storeMock.readAgentTemplateById.mockResolvedValue(WITH_ARTIFACTS));

  it("names in the row's ref the revisions the row stands for, the corrected one when a person saved it (cinatra#7468)", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, surfacedValues: { title: "About us", page: TARGETS } }));
    shownItems.readShownItemVersionsFor.mockResolvedValue({ "rev-1": "rev-9" });
    const state = await read();
    if (state.state !== "pending") throw new Error("expected a pending card");
    const row = state.rows[1] as { ref: string };
    expect(decodePublishDecisionIslandRef(row.ref)?.versions).toBe(
      publishItemVersionsKey([{ artifactId: "art-1", representationRevisionId: "rev-9" }]));
    expect(shownItems.readShownItemVersionsFor).toHaveBeenCalledWith("org-1", expect.objectContaining({ id: "d1" }), WHO);
    // One reading for the ref and the headers: the names above the preview are asked for exactly the same revisions.
    expect(shownItems.readShownItemVersionsFor).toHaveBeenCalledTimes(1);
    expect(proven.readProvenPublishDecisionSubject).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: "page", versions: decodePublishDecisionIslandRef(row.ref)?.versions }));
  });

  it("shows the recorded revisions when the corrected ones cannot be read (cinatra#7468)", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, surfacedValues: { page: TARGETS } }));
    shownItems.readShownItemVersionsFor.mockRejectedValue(new Error("read failed"));
    const state = await read();
    if (state.state !== "pending") throw new Error("expected a pending card");
    expect(decodePublishDecisionIslandRef((state.rows[0] as { ref: string }).ref)?.versions).toBe(publishItemVersionsKey(TARGETS));
  });

  it("draws the row with a publish-decision island ref that names the run, the decision and the input", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, surfacedValues: { title: "About us", page: TARGETS } }));
    const state = await read();
    if (state.state !== "pending") throw new Error("expected a pending card");
    expect(state.rows[0]).toEqual({ label: "Title", value: "About us" });
    const row = state.rows[1] as { kind: string; label: string; ref: string; islandSrc: null };
    expect(row).toMatchObject({ kind: "artifacts", label: "Proposed page", islandSrc: null });
    expect(decodePublishDecisionIslandRef(row.ref)).toEqual({ runId: "run-1", decisionId: "d1", input: "page",
      versions: publishItemVersionsKey(TARGETS) });
    // Not a gate ref, and no target id travels in the ref.
    expect(decodeLifecycleGateRef(row.ref)).toBeNull();
    expect(row.ref).not.toContain("rev-1");
    expect(row.ref).not.toContain("art-1");
  });

  it.each([
    ["a value that is not a list", "art-1"],
    ["an empty list", []],
    ["a list with a malformed entry", [...TARGETS, { artifactId: "art-2" }]],
  ])("a surfaced %s draws the row with no ref, never drops it", async (_name, page) => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, surfacedValues: { title: "About us", page } }));
    const state = await read();
    if (state.state !== "pending") throw new Error("expected a pending card");
    expect(state.rows).toEqual([
      { label: "Title", value: "About us" },
      { kind: "artifacts", label: "Proposed page", ref: null, islandSrc: null, headers: null },
    ]);
  });

  it("names the row's items only after they are proven for this reader, before and after the answer", async () => {
    const two = [...TARGETS, { artifactId: "art-2", representationRevisionId: "rev-2" }];
    // One header for each item that is asked for, so a card that asks for the first only shows one.
    const headerOf = (target: { artifactId: string; representationRevisionId: string }) =>
      ({ title: target.artifactId, typeLabel: "Page", objectType: "page", revisionId: target.representationRevisionId, facts: [] });
    pinned.readPinnedTargetHeaders.mockImplementation(async (targets: typeof TARGETS) => ({ headers: targets.map(headerOf), complete: true }));
    // The third: answered between the two readings of the decision. Each asks for the live reading.
    for (const [status, decided] of [["parked", false], ["released", true], ["parked", true]] as const) {
      proven.readProvenPublishDecisionSubject.mockResolvedValue({ targets: two, decided });
      decisions.readLatestDecisionForRun.mockResolvedValue(
        decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, status, decidedBy: "user-b", surfacedValues: { page: two } }),
      );
      const state = await read();
      if (state.state === "none") throw new Error("expected a card");
      // red-first-expect: the headers of the proven items
      expect((state.rows[0] as { headers?: unknown }).headers, "the headers of the proven items").toEqual(two.map(headerOf));
      expect(proven.readProvenPublishDecisionSubject).toHaveBeenLastCalledWith(expect.objectContaining({ runId: "run-1", decisionId: "d1", input: "page" }));
      expect(pinned.readPinnedTargetHeaders).toHaveBeenLastCalledWith(two, expect.objectContaining({ orgId: "org-1" }), false);
    }
    proven.readProvenPublishDecisionSubject.mockResolvedValue(null);
    pinned.readPinnedTargetHeaders.mockClear();
    const refused = await read();
    if (refused.state === "none") throw new Error("expected a card");
    expect((refused.rows[0] as { headers?: unknown }).headers).toBeNull();
    expect(pinned.readPinnedTargetHeaders).not.toHaveBeenCalled();
  });

  it("each items row names its own items", async () => {
    const targetsOf = (input: string) => [{ artifactId: `art-${input}`, representationRevisionId: `rev-${input}` }];
    const declaredRows = ["page", "mail"].map((input) => ({ kind: "artifacts", label: `Proposed ${input}`, input }));
    proven.readProvenPublishDecisionSubject.mockImplementation(async ({ input }: { input: string }) => ({ targets: targetsOf(input), decided: false }));
    pinned.readPinnedTargetHeaders.mockImplementation(async ([target]: { artifactId: string; representationRevisionId: string }[]) => ({
      headers: [{ title: target!.artifactId, typeLabel: "Item", objectType: "item", revisionId: target!.representationRevisionId, facts: [] }], complete: true,
    }));
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows, surfacedValues: { page: targetsOf("page"), mail: targetsOf("mail") } }));
    const state = await read();
    if (state.state === "none") throw new Error("expected a card");
    // red-first-expect: each row with its own item
    expect(state.rows.map((row) => [row.label, (row as { headers?: { title: string }[] }).headers?.map((header) => header.title)]), "each row with its own item")
      .toEqual([["Proposed page", ["art-page"]], ["Proposed mail", ["art-mail"]]]);
  });

  it("a row whose input the stop did not surface is dropped, as every kind is", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, surfacedValues: { title: "About us" } }));
    const state = await read();
    if (state.state !== "pending") throw new Error("expected a pending card");
    expect(state.rows).toEqual([{ label: "Title", value: "About us" }]);
  });

  it("a settled card keeps the row, with a ref for the same decision", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(
      decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, status: "released", decidedBy: "user-b", surfacedValues: { page: TARGETS } }),
    );
    const state = await read();
    if (state.state !== "approved") throw new Error("expected an approved card");
    const row = state.rows[0] as { ref: string };
    expect(decodePublishDecisionIslandRef(row.ref)).toEqual({ runId: "run-1", decisionId: "d1", input: "page",
      versions: publishItemVersionsKey(TARGETS) });
  });
});

describe("a decision's rows are the ones its template declared at the park (review finding 2)", () => {
  const AT_PARK = [{ label: "Title", input: "title" }, { label: "Where", input: "channel" }];
  // A recompile after the park: new labels, an input renamed, a row added that names an identifier.
  const RECOMPILED = {
    ...TEMPLATE,
    publishRows: { post: [{ label: "Headline", input: "headline" }, { label: "Record", input: "secretId" }] },
  };
  const STORED_ROWS = [{ label: "Title", value: "Autumn launch" }, { label: "Where", value: "Blog" }];

  it("a parked decision keeps its stored labels and inputs after the template is recompiled", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue(RECOMPILED);
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: AT_PARK }));
    const card = await read();
    expect(card.state).toBe("pending");
    expect((card as { rows: unknown }).rows).toEqual(STORED_ROWS);
  });

  it("a settled decision keeps its stored labels and inputs after the template is recompiled", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue(RECOMPILED);
    for (const settled of [
      decision({ status: "released", decidedBy: "user-b", declaredRows: AT_PARK }),
      decision({ status: "declined", decidedBy: "user-b", decisionNote: "No.", declaredRows: AT_PARK }),
      decision({ status: "expired", declaredRows: AT_PARK }),
    ]) {
      decisions.readLatestDecisionForRun.mockResolvedValue(settled);
      const card = await read();
      expect((card as { rows: unknown }).rows, settled.status as string).toEqual(STORED_ROWS);
    }
  });

  it("a stored empty declaration draws no rows, even when the template now declares some", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: [] }));
    expect((await read() as { rows: unknown }).rows).toEqual([]);
  });

  // cinatra#4738: the artifacts row a decision kept at its park draws with its island ref, whatever the template now says.
  it("a stored artifacts row draws with the decision's island ref after the template drops it", async () => {
    storeMock.readAgentTemplateById.mockResolvedValue(RECOMPILED);
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      declaredRows: [{ kind: "artifacts", label: "Proposed page", input: "page" }],
      surfacedValues: { page: [{ artifactId: "art-1", representationRevisionId: "rev-1" }] },
    }));
    const card = await read();
    if (card.state !== "pending") throw new Error("expected a pending card");
    const row = card.rows[0] as { kind: string; label: string; ref: string };
    expect(row).toMatchObject({ kind: "artifacts", label: "Proposed page", islandSrc: null });
    expect(decodePublishDecisionIslandRef(row.ref)).toMatchObject({ runId: "run-1", decisionId: "d1", input: "page" });
  });

  it("shows no rows without a recorded declaration, even after recompilation", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: null }));
    expect((await read() as { rows: unknown }).rows).toEqual([]);
    storeMock.readAgentTemplateById.mockResolvedValue(RECOMPILED);
    expect((await read() as { rows: unknown }).rows).toEqual([]);
  });
});

// cinatra#4758: THE CARD'S ANSWER. Allow and Do not allow take the existing decision roads (approvePublishDecision and
// declinePublishDecision, which check run.execute then run.approveHitl and write the one guarded decision); the site
// widget's answer takes their widget-reader twins. The card is told to read again if Allow could not show the items or resumed nothing.
describe("the card's answer (cinatra#4758)", () => {
  type Decide = (input: { runId: string; decisionId: string; answer: "approve" | "decline"; note?: string | null }, who: typeof WHO) => Promise<string>;
  const decideFor = (name: string): Decide => {
    const fn = (core as unknown as Record<string, unknown>)[name];
    expect(typeof fn, `${name} is exported`).toBe("function");
    return fn as Decide;
  };

  beforeEach(() => {
    access.approvePublishDecision.mockResolvedValue({ ok: true, resumed: true });
    access.declinePublishDecision.mockResolvedValue({ ok: true, runStopped: true });
    access.approvePublishDecisionAsWidgetReader.mockResolvedValue({ ok: true, resumed: true });
    access.declinePublishDecisionAsWidgetReader.mockResolvedValue({ ok: true, runStopped: true });
  });

  it("Allow releases the run through the approve road, as this person, and is decided", async () => {
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "approve", note: "" }, WHO)).toBe("decided");
    expect(access.approvePublishDecision).toHaveBeenCalledWith({ runId: "run-1", decisionId: "d1", actorContext: WHO.actor, roleHints: WHO.roleHints });
    expect(access.declinePublishDecision).not.toHaveBeenCalled();
  });

  it("hands Allow the revisions of the refs the card showed, those of this run's decision only (cinatra#7468)", async () => {
    const ref = (over: Record<string, string>) =>
      encodePublishDecisionIslandRef({ runId: "run-1", decisionId: "d1", input: "page", versions: "shown-1", ...over })!;
    const shown = [ref({}), ref({ runId: "run-2", input: "other" }), ref({ decisionId: "d2", input: "third" }), "not-a-ref"];
    await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "approve", shown } as never, WHO);
    expect((access.approvePublishDecision.mock.calls[0]![0] as { shownVersions?: unknown }).shownVersions).toEqual({ page: "shown-1" });
  });

  it("Do not allow stops the run through the decline road, with the note recorded, and is decided", async () => {
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "decline", note: "Not ready yet." }, WHO)).toBe("decided");
    expect(access.declinePublishDecision).toHaveBeenCalledWith({
      runId: "run-1", decisionId: "d1", actorContext: WHO.actor, roleHints: WHO.roleHints, note: "Not ready yet.",
    });
    expect(access.approvePublishDecision).not.toHaveBeenCalled();
  });

  it("a blank note is no note, and Allow never carries one", async () => {
    await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "decline", note: "   " }, WHO);
    expect((access.declinePublishDecision.mock.calls[0]![0] as { note: unknown }).note).toBeNull();
    await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "approve", note: "a note" }, WHO);
    expect(access.approvePublishDecision.mock.calls[0]![0]).not.toHaveProperty("note");
  });

  it("a second answer after the request was decided is no longer open", async () => {
    access.declinePublishDecision.mockResolvedValue({ ok: false, code: "publish_decision_not_open", currentStatus: "released" });
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "decline", note: "" }, WHO)).toBe("not_open");
    access.approvePublishDecision.mockResolvedValue({ ok: false, code: "publish_decision_not_open", currentStatus: "declined" });
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "approve", note: "" }, WHO)).toBe("not_open");
  });

  it.each([
    [{ ok: false, code: "publish_decision_items_not_shown" }, "reread"],
    [{ ok: false, code: "publish_review_not_approved" }, "failed"],
    [{ ok: true, resumed: false }, "reread"],
    [{ ok: false, code: "publish_decision_not_open", currentStatus: "parked" }, "reread"],
    [{ ok: false, code: "publish_decision_not_open", currentStatus: "released" }, "not_open"],
    [{ ok: false, code: "publish_decision_not_open", currentStatus: null }, "not_open"],
  ] as const)("Allow maps %o to %s", async (answer, outcome) => {
    access.approvePublishDecision.mockResolvedValue(answer);
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "approve" }, WHO)).toBe(outcome);
  });

  it("a reader who may view but not decide is refused by the road's own access check: failed, nothing else told", async () => {
    access.declinePublishDecision.mockRejectedValue(Object.assign(new Error("Run access denied."), { statusCode: 403 }));
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "decline", note: "x" }, WHO)).toBe("failed");
    access.approvePublishDecision.mockRejectedValue(Object.assign(new Error("Run access denied."), { statusCode: 403 }));
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "approve", note: "" }, WHO)).toBe("failed");
  });

  it.each([
    ["no run id", { runId: "", answer: "approve" }],
    ["an unknown answer", { runId: "run-1", decisionId: "d1", answer: "publish" }],
    ["a note that is not text", { runId: "run-1", decisionId: "d1", answer: "decline", note: 7 }],
    ["more shown refs than a card holds", { runId: "run-1", decisionId: "d1", answer: "approve", shown: ["a", "b", "c", "d", "e"] }],
    ["no decision (an answer must name the decision the card shows)", { runId: "run-1", answer: "approve" }],
    ["an empty decision", { runId: "run-1", decisionId: "", answer: "decline" }],
  ])("%s is failed, and no road is taken", async (_label, input) => {
    expect(await decideFor("decidePublishDecisionCardForActor")(input as never, WHO)).toBe("failed");
    expect(access.approvePublishDecision).not.toHaveBeenCalled();
    expect(access.declinePublishDecision).not.toHaveBeenCalled();
  });

  // both doors hand the roads the decision the card showed, so the roads' guarded write lands
  // only on that decision.
  it.each([
    ["the session door", "decidePublishDecisionCardForActor", "approvePublishDecision", "declinePublishDecision"],
    ["the widget door", "decidePublishDecisionCardForWidgetReader", "approvePublishDecisionAsWidgetReader", "declinePublishDecisionAsWidgetReader"],
  ] as const)("%s hands both roads the decision the card showed", async (_label, door, approve, decline) => {
    await decideFor(door)({ runId: "run-1", decisionId: "d-shown", answer: "approve", note: "" }, WHO);
    await decideFor(door)({ runId: "run-1", decisionId: "d-shown", answer: "decline", note: "" }, WHO);
    expect(access[approve].mock.calls[0]![0]).toMatchObject({ runId: "run-1", decisionId: "d-shown" });
    expect(access[decline].mock.calls[0]![0]).toMatchObject({ runId: "run-1", decisionId: "d-shown" });
  });

  it("the site widget's answer takes the widget-reader roads, never the session ones", async () => {
    const decide = decideFor("decidePublishDecisionCardForWidgetReader");
    expect(await decide({ runId: "run-1", decisionId: "d1", answer: "approve", note: "" }, WHO)).toBe("decided");
    expect(await decide({ runId: "run-1", decisionId: "d1", answer: "decline", note: "Not ready yet." }, WHO)).toBe("decided");
    expect(access.approvePublishDecisionAsWidgetReader).toHaveBeenCalledTimes(1);
    expect((access.declinePublishDecisionAsWidgetReader.mock.calls[0]![0] as { note: unknown }).note).toBe("Not ready yet.");
    expect(access.approvePublishDecision).not.toHaveBeenCalled();
    expect(access.declinePublishDecision).not.toHaveBeenCalled();
  });
});

// cinatra#7458: what a prompt window's assistant is told of the publish step. Unlike the card, which draws nothing when
// it cannot be read, this read tells "does not wait there" (null) apart from "cannot be told" (it throws).
// red-first-expect: readPublishStepWait is not a function
describe("whether a run waits at its publish card, for one reader", () => {
  const wait = (run: Record<string, unknown> = {}) => readPublishStepWait({ ...RUN, ...run } as unknown as Run, WHO);
  const released = () => decision({ status: "released", decidedBy: "user-b", gateTaskId: "task-1" });

  it("an open request waits, also when the hold has not moved the run's status yet", async () => {
    expect(await wait()).toEqual({ allowAgain: false, mayDecide: true });
    expect(await wait({ status: "running" })).toEqual({ allowAgain: false, mayDecide: true });
  });

  it("a request without card rows waits the same way", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: null, surfacedValues: {} }));
    expect(await wait()).toEqual({ allowAgain: false, mayDecide: true });
  });

  it("asks the card's own decide check for this reader", async () => {
    access.enforcePublishDecisionAccess.mockRejectedValue(new Error("Forbidden"));
    expect(await wait()).toEqual({ allowAgain: false, mayDecide: false });
    expect(access.enforcePublishDecisionAccess).toHaveBeenCalledWith({
      runId: "run-1",
      actorContext: WHO.actor,
      roleHints: WHO.roleHints,
    });
  });

  it("an allowed change whose run did not go on waits for Allow again", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(released());
    access.releasedPublishAwaitsResume.mockResolvedValue(true);
    expect(await wait()).toEqual({ allowAgain: true, mayDecide: true });
    access.enforcePublishDecisionAccess.mockRejectedValue(new Error("Forbidden"));
    expect(await wait()).toEqual({ allowAgain: true, mayDecide: false });
  });

  it("no request, an answered one the run went on from, and an ended run wait for nothing", async () => {
    for (const row of [null, ...["run_ended", "declined", "expired"].map((status) => decision({ status })), released()]) {
      decisions.readLatestDecisionForRun.mockResolvedValue(row);
      expect(await wait()).toBeNull();
    }
    decisions.readLatestDecisionForRun.mockResolvedValue(decision());
    expect(await wait({ status: "failed" })).toBeNull();
    decisions.readLatestDecisionForRun.mockResolvedValue(released());
    decisions.readAllowedRunEnd.mockResolvedValue("ended_unchanged");
    access.releasedPublishAwaitsResume.mockResolvedValue(true);
    expect(await wait()).toBeNull();
  });

  it("throws when it cannot be told, never null", async () => {
    decisions.readLatestDecisionForRun.mockRejectedValueOnce(new Error("db down"));
    await expect(wait()).rejects.toThrow();
    decisions.readLatestDecisionForRun.mockResolvedValue(released());
    decisions.readAllowedRunEnd.mockResolvedValueOnce(null);
    await expect(wait()).rejects.toThrow();
    decisions.readAllowedRunEnd.mockRejectedValueOnce(new Error("db down"));
    await expect(wait()).rejects.toThrow();
    access.releasedPublishAwaitsResume.mockResolvedValueOnce(null);
    await expect(wait()).rejects.toThrow();
    access.releasedPublishAwaitsResume.mockRejectedValueOnce(new Error("redis down"));
    await expect(wait()).rejects.toThrow();
  });
});
