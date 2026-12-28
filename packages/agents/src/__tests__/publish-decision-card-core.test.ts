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
  publishRowItemsShown: vi.fn(),
  readRevisionsMadeByRun: vi.fn(),
  publishCardRowsOf: () => [],
}));
vi.mock("../publish-decision-store", () => decisions);

vi.mock("../declared-review-pause", () => ({ CARD_NOT_ANSWERED: Symbol("not answered"), cardItemsAdmittedByEarlierReviews: vi.fn() }));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({}));
vi.mock("@/lib/owner-display-names", () => ({}));
vi.mock("@/lib/authz/build-actor-context", () => ({ buildActorContextFromPrimitive: () => ({}) }));
const artifacts = vi.hoisted(() => ({ readArtifactForDetail: vi.fn(), readArtifactForSettledReview: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-service", () => artifacts);

const access = vi.hoisted(() => ({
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

import { PUBLISH_ROWS_MAX } from "../publish-decision-card";
import * as core from "../publish-decision-card-core";
import {
  publishDecisionCardStateForRun,
  publishDecisionCardStateForWidgetRun,
  resolvePublishDecisionCardStateForActor,
} from "../publish-decision-card-core";
import { decodeLifecycleGateRef, decodePublishDecisionIslandRef } from "@/lib/lifecycle/lifecycle-card-ref";

// Loaded where it is used: a tree without this module fails its tests, not the file.
const parsed = async (card: unknown) => (await import("../publish-decision-card-transport")).parsePublishDecisionCardState(card);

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
    status: "parked", runGeneration: 0,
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

/** The row the stop records for the items approved in the last review. */
const REVIEWED_ROW = { kind: "artifacts", label: "Approved in the last review", input: "cinatra_reviewed_items" };

type Run = Parameters<typeof publishDecisionCardStateForRun>[0];
const read = () => publishDecisionCardStateForRun(RUN as unknown as Run, WHO);

beforeEach(() => {
  vi.resetAllMocks();
  storeMock.readAgentRunById.mockResolvedValue(RUN);
  storeMock.readAgentTemplateById.mockResolvedValue(TEMPLATE);
  decisions.readLatestDecisionForRun.mockResolvedValue(decision());
  access.enforcePublishDecisionAccess.mockResolvedValue({ run: RUN, deciderId: "user-a", authority: {} });
  access.releasedPublishAwaitsResume.mockResolvedValue(false);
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

  it("draws the row with a publish-decision island ref that names the run, the decision and the input", async () => {
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({ declaredRows: WITH_ARTIFACTS.publishRows.post, surfacedValues: { title: "About us", page: TARGETS } }));
    const state = await read();
    if (state.state !== "pending") throw new Error("expected a pending card");
    expect(state.rows[0]).toEqual({ label: "Title", value: "About us" });
    const row = state.rows[1] as { kind: string; label: string; ref: string; islandSrc: null; headers: null; target: null };
    expect(row).toMatchObject({ kind: "artifacts", label: "Proposed page", islandSrc: null, headers: null, target: null });
    expect(decodePublishDecisionIslandRef(row.ref)).toEqual({ runId: "run-1", decisionId: "d1", input: "page" });
    // Not a gate ref, and no target id travels on the card.
    expect(decodeLifecycleGateRef(row.ref)).toBeNull();
    expect(JSON.stringify(state)).not.toContain("rev-1");
    expect(JSON.stringify(state)).not.toContain("art-1");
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
      { kind: "artifacts", label: "Proposed page", ref: null, islandSrc: null, headers: null, target: null },
    ]);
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
    expect(decodePublishDecisionIslandRef(row.ref)).toEqual({ runId: "run-1", decisionId: "d1", input: "page" });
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

  it("addresses the frozen reviewed items without a heading", async () => {
    const { input } = REVIEWED_ROW;
    decisions.readLatestDecisionForRun.mockResolvedValue(decision({
      declaredRows: [REVIEWED_ROW, { label: "Title", input: "title" }],
      surfacedValues: { title: "Draft", [input]: [{ artifactId: "art-1", representationRevisionId: "rev-1" }] },
    }));
    const card = await read();
    if (card.state !== "pending") throw new Error("expected a pending card");
    expect(card.rows, "reviewed items must come first").toEqual([
      { kind: "artifacts", label: null, ref: expect.any(String), islandSrc: null, headers: null, target: null },
      { label: "Title", value: "Draft" },
    ]);
    expect(decodePublishDecisionIslandRef((card.rows[0] as { ref: string }).ref)).toEqual({ runId: "run-1", decisionId: "d1", input });
    const [panel, title] = card.rows;
    const full = { ...card, rows: [panel, ...Array(PUBLISH_ROWS_MAX).fill(title)] };
    expect(await parsed(full)).toEqual(full);
    expect(await parsed({ ...card, rows: [title, panel] })).toBeNull();
    expect(await parsed({ ...card, rows: [...full.rows, title] })).toBeNull();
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
    expect(row).toMatchObject({ kind: "artifacts", label: "Proposed page", islandSrc: null, headers: null, target: null });
    expect(decodePublishDecisionIslandRef(row.ref)).toEqual({ runId: "run-1", decisionId: "d1", input: "page" });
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
// widget's answer takes their widget-reader twins. The card is told only: decided, no longer open, or failed.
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
    // An Allow that met a run no longer waiting at this decision (another Allow released it) resumed nothing.
    access.approvePublishDecision.mockResolvedValue({ ok: true, resumed: false });
    expect(await decideFor("decidePublishDecisionCardForActor")({ runId: "run-1", decisionId: "d1", answer: "approve", note: "" }, WHO)).toBe("not_open");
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

describe("the approved items", () => {
  const targets = (ids: string[]) => ids.map((representationRevisionId, i) => ({ artifactId: `a${i}`, representationRevisionId }));
  function park(ids: string[], overrides: Record<string, unknown> = {}) {
    const items = targets(ids);
    decisions.readLatestDecisionForRun.mockResolvedValue(
      decision({ orgId: RUN.orgId, declaredRows: [REVIEWED_ROW], surfacedValues: { cinatra_reviewed_items: items }, ...overrides }));
    decisions.publishRowItemsShown.mockResolvedValue({ shown: true, targets: items });
  }

  beforeEach(() => {
    decisions.readRevisionsMadeByRun.mockResolvedValue(true);
    artifacts.readArtifactForDetail.mockImplementation(({ artifactId }) => ({
      kind: "ok", artifact: { artifactId, title: `Draft ${artifactId}`, ownerLevel: "personal",
        visibility: "private", mime: "text/plain", updatedAt: "2026-01-01T00:00:00Z" },
    }));
  });

  it("keeps the approved order and leaves addresses to the cookie host", async () => {
    const ids = ["r3", "r1", "r2"];
    park(ids);
    decisions.publishRowItemsShown.mockResolvedValue({ shown: true, targets: targets(ids), from: "earlier-reviews" });
    decisions.readRevisionsMadeByRun.mockResolvedValue(false);
    const card = await resolvePublishDecisionCardStateForActor({ runId: RUN.id, who: WHO });
    expect(card, "one row per approved item").toMatchObject({
      rows: ids.map((revisionId, i) => ({
        label: null, ref: expect.any(String), islandSrc: null, headers: [{ revisionId, title: `Draft a${i}` }], target: revisionId,
      })),
    });
    expect(await parsed(card)).toEqual(card);
    expect(decisions.readRevisionsMadeByRun).not.toHaveBeenCalled();
  });

  it("draws the items of an agent's own row the same way, under its label", async () => {
    const ids = ["r3", "r1"];
    park(ids, {
      surfacedValues: { senderEmail: "a@example.org", emailBodies: targets(ids), callToAction: "Call us" },
      declaredRows: [
        { label: "From", input: "senderEmail" }, { kind: "artifacts", label: "Emails", input: "emailBodies" },
        { label: "Call to action", input: "callToAction" },
      ],
    });
    const card = await read();
    expect(card, "one box per email, each with its header").toMatchObject({ rows: [
      { label: "From", value: "a@example.org" },
      ...ids.map((revisionId, i) => ({
        kind: "artifacts", label: "Emails", ref: expect.any(String), headers: [{ revisionId, title: `Draft a${i}` }], target: revisionId,
      })),
      { label: "Call to action", value: "Call us" },
    ] });
    expect(await parsed(card)).toEqual(card);
    if (card.state === "none") throw new Error("expected a card");
    expect(decodePublishDecisionIslandRef((card.rows[1] as { ref: string }).ref)).toEqual({ runId: "run-1", decisionId: "d1", input: "emailBodies" });
  });

  it("uses the historical read for a decided subject", async () => {
    park(["r1"], { status: "expired" });
    artifacts.readArtifactForSettledReview.mockReturnValue({ kind: "ok", artifact: {
      artifactId: "a0", title: "Draft", ownerLevel: "personal", visibility: "private", mime: "text/plain",
      updatedAt: "2026-01-01T00:00:00Z",
    } });
    expect(await read()).toMatchObject({ rows: [{ headers: [{ title: "Draft", revisionId: "r1" }], target: null }] });
    expect(artifacts.readArtifactForDetail).not.toHaveBeenCalled();
  });

  it.each([
    ["approved", { status: "released", decidedBy: "user-b" }, { deciderName: "Dana Okafor" }],
    ["declined", { status: "declined", decidedBy: "user-b", decisionNote: "Not ready yet." }, { deciderName: "Dana Okafor", reason: "Not ready yet." }],
    ["expired", { status: "expired" }, {}],
  ])("keeps a box for each item once the card is %s", async (state, answer, told) => {
    const ids = ["r3", "r1"];
    park(ids, answer);
    artifacts.readArtifactForSettledReview.mockImplementation(artifacts.readArtifactForDetail.getMockImplementation()!);
    const card = await read();
    expect(card, "one box per item of a settled card").toMatchObject({ state, ...told,
      rows: ids.map((revisionId, i) => ({ headers: [{ revisionId, title: `Draft a${i}` }], target: revisionId })) });
    expect(await parsed(card)).toEqual(card);
  });

  async function expectAggregate(who: typeof WHO) {
    const card = await publishDecisionCardStateForRun(RUN as unknown as Run, who);
    expect(card).toMatchObject({ rows: [{ kind: "artifacts", label: null, ref: expect.any(String), headers: null, target: null, islandSrc: null }] });
    expect(JSON.stringify(card)).not.toContain("Draft");
  }

  // The review card's own rule: the headers this reader may read, over one box for all items.
  it.each([
    ["denied item", 2], ["shared revision", 3], ["13 items", 12], ["inexact revision", 3], ["one item", 1],
  ] as const)("draws one box under the readable headers for %s", async (reason, named) => {
    const ids = Array.from({ length: reason === "13 items" ? 13 : reason === "one item" ? 1 : 3 }, (_, i) => `r${i}`);
    if (reason === "shared revision") ids[1] = ids[0];
    if (reason === "inexact revision") ids[1] = ".";
    if (reason === "denied item") artifacts.readArtifactForDetail.mockReturnValueOnce({ kind: "denied" });
    park(ids);
    const card = await read();
    if (card.state === "none") throw new Error("expected a card");
    const [row, ...rest] = card.rows as { headers: { title: string }[] | null; target: string | null }[];
    expect(rest).toEqual([]);
    expect(row.target).toBeNull();
    const titles = ids.map((_, i) => `Draft a${i}`);
    expect(row.headers?.map((header) => header.title)).toEqual(
      reason === "denied item" ? titles.slice(1) : titles.slice(0, named));
    expect(await parsed(card)).toEqual(card);
  });

  it.each(["another organization", "unreadable run", "item not shown", "unproven revision", "proof error"])("reads no title for %s", async (reason) => {
    park(["r1"]);
    const who = reason === "another organization"
      ? { ...WHO, roleHints: { ...WHO.roleHints, actorOrganizationId: "org-2" } } : WHO;
    if (reason === "unreadable run") storeMock.readAgentRunById.mockResolvedValue(null);
    if (reason === "item not shown") decisions.publishRowItemsShown.mockResolvedValue({ shown: false });
    if (reason === "unproven revision") decisions.readRevisionsMadeByRun.mockResolvedValue(false);
    if (reason === "proof error") decisions.readRevisionsMadeByRun.mockRejectedValue(new Error("unavailable"));
    await expectAggregate(who);
    expect(artifacts.readArtifactForDetail).not.toHaveBeenCalled();
    expect(artifacts.readArtifactForSettledReview).not.toHaveBeenCalled();
  });
});
