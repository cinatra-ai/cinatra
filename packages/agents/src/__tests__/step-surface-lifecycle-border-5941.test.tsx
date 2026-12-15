// @vitest-environment jsdom
// A SURFACE OF STEP DATA FILLS ONLY THE AGENT INPUT CARD (cinatra#5941). The run
// asks one function, `pauseMayCarryStepSurface`, by its own predicates, where it
// publishes a surface and where a screen mounts one: a context ask, an artifact
// review and a host-inserted publish gate keep core's card whatever surface
// their id carries; the agent's own input, a setup question included, may be
// drawn by one. On main every surface drawn is an agent
// input, so what is drawn does not change. Made-up steps only.
//
// red-first-expect: to be undefined
// red-first-expect: is not a function
import { describe, expect, it, vi } from "vitest";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { LIFECYCLE_CARD_KINDS, LIFECYCLE_MOMENTS } from "@cinatra-ai/agent-ui-protocol/renderable-views";

import * as submit from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const RUN = "run-5941-border";
const id = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
const choiceFrames = (reviewTaskId: string) =>
  translateChoiceGateToA2Ui({
    surfaceId: id(reviewTaskId),
    question: "Which one?",
    rows: [{ id: "row-a", title: "One" }],
    selection: "one",
    minSelected: 1,
    emptyText: "Nothing yet.",
    read: "ok",
    submitAction: { name: "submit", label: "Continue" },
  }).map((m) => readA2UiFrame(m, RUN));
const surfacesFor = (...ids: string[]) => Object.fromEntries(ids.map((r) => [id(r), choiceFrames(r)]));

describe("the shared mount selects a surface by the kind of pause first", () => {
  it("an agent input step keeps its choice surface", () => {
    // red-first-pin: an agent input step keeps its choice surface
    const surfaces = surfacesFor("wayflow-task-1");
    const gate = { reviewTaskId: "wayflow-task-1", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: null };
    expect(shared.selectGateSurface({ runId: RUN, gate, surfaces })?.kind).toBe("choice");
  });

  it("a setup question is the agent's own input and may be drawn by its surface", () => {
    // red-first-pin: a setup question is the agent's own input
    const surfaces = surfacesFor(`setup-${RUN}`);
    const gate = { reviewTaskId: `setup-${RUN}`, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: "topic" };
    expect(shared.selectGateSurface({ runId: RUN, gate, surfaces })?.kind).toBe("choice");
  });

  it("an artifact review keeps core's review card", () => {
    const surfaces = surfacesFor("wayflow-task-2");
    const gate = {
      reviewTaskId: "wayflow-task-2",
      xRenderer: ARTIFACT_REVIEW_REDIRECT_RENDERER_ID,
      fieldName: null,
      // The review interrupt carries its lifecycle card ref.
      values: { lifecycleCardRef: "made-up-ref", reviewTaskId: "wayflow-task-2" },
    };
    expect(shared.selectGateSurface({ runId: RUN, gate, surfaces })).toBeUndefined();
  });

  it("a context ask keeps core's context step", () => {
    const surfaces = surfacesFor("wayflow-task-3");
    const gate = {
      reviewTaskId: "wayflow-task-3",
      xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
      fieldName: null,
      // The message a context ask carries, read by the run's own predicate.
      values: { slotMeta: { slotId: "slot-1", resolutionMode: "pick" }, candidates: [], selectedRefs: [] },
    };
    expect(shared.selectGateSurface({ runId: RUN, gate, surfaces })).toBeUndefined();
  });
});

describe("pauseMayCarryStepSurface", () => {
  const agentInput = { reviewTaskId: "wayflow-task-9", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID };

  it("answers yes only for the agent's own input moment, a setup question included", () => {
    expect(submit.pauseMayCarryStepSurface(agentInput)).toBe(true);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, reviewTaskId: `setup-${RUN}` })).toBe(true);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, asksForContext: true })).toBe(false);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, reviewsArtifact: true })).toBe(false);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, publishGate: true })).toBe(false);
  });

  it("rules on every lifecycle card kind and moment, and only the agent input card and moment carry a surface", () => {
    expect(Object.keys(submit.STEP_SURFACE_CARD_RULING).sort()).toEqual([...LIFECYCLE_CARD_KINDS].sort());
    expect(Object.keys(submit.STEP_SURFACE_MOMENT_RULING).sort()).toEqual([...LIFECYCLE_MOMENTS].sort());
    expect(Object.entries(submit.STEP_SURFACE_CARD_RULING).filter(([, v]) => v).map(([k]) => k)).toEqual(["agent_hitl_screen"]);
    expect(Object.entries(submit.STEP_SURFACE_MOMENT_RULING).filter(([, v]) => v).map(([k]) => k)).toEqual(["hitl"]);
  });
});
