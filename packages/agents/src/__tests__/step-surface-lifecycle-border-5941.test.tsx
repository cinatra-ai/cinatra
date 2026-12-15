// @vitest-environment jsdom
// A SURFACE OF STEP DATA FILLS ONLY THE AGENT INPUT CARD (cinatra#5941). Core's
// ruling, `pauseMayCarryStepSurface`, is asked by construction: the surface
// adapter is built with it and asks it, with the facts the run hands it, before
// it publishes a declared choice or a form; the shared mount asks it with the
// facts core put on the gate before it draws. A context ask, an artifact review
// and a host-inserted publish gate keep core's card; the agent's own input, a
// setup question included, may be drawn by a surface. Nothing drawn on main
// changes. Made-up steps only.
//
// red-first-expect: expected 3 to be +0
// red-first-expect: is not a function
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateChoiceGateToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { LIFECYCLE_CARD_KINDS, LIFECYCLE_MOMENTS } from "@cinatra-ai/agent-ui-protocol/renderable-views";

vi.mock("server-only", () => ({}));
vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { A2UiAdapter } from "@cinatra-ai/agent-ui-protocol/server";
import * as submit from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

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
const declaration = { rowsFrom: "candidates", selection: "one" as const, minSelected: 1, question: "Which one?", submitLabel: "Use it", emptyText: "None.", errorText: "Unreadable." };
const choice = { declaration, rows: [{ id: "row-a", title: "One" }] };
const agentInput = { reviewTaskId: "wayflow-task-9", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID };

afterEach(() => cleanup());

/** What an adapter built with core's ruling publishes for one pause. */
async function published(call: (adapter: A2UiAdapter) => void): Promise<number> {
  const messages: unknown[] = [];
  const adapter = new A2UiAdapter(RUN, RUN, async (m) => void messages.push(m), undefined, undefined, submit.pauseMayCarryStepSurface);
  call(adapter);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  return messages.length;
}

describe("the surface adapter asks core's ruling itself", () => {
  it("publishes an agent input's choice", async () => {
    // red-first-pin: publishes an agent input's choice
    expect(await published((a) => a.onInterrupt({}, agentInput.xRenderer, {}, agentInput.reviewTaskId, undefined, choice, agentInput))).toBe(3);
  });

  it("publishes a setup question's choice: the agent's own input", async () => {
    // red-first-pin: publishes a setup question's choice
    const setup = { reviewTaskId: `setup-${RUN}`, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID };
    expect(await published((a) => a.onInterrupt({}, setup.xRenderer, {}, setup.reviewTaskId, undefined, choice, setup))).toBe(3);
  });

  it("a forwarding helper cannot publish a choice for an artifact review", async () => {
    // The run's facts of a review pause, handed on by a helper with the choice.
    const forward = (adapter: A2UiAdapter, c: typeof choice, pause: submit.PauseSurfaceFacts) =>
      adapter.onInterrupt({}, pause.xRenderer, {}, pause.reviewTaskId, undefined, c, pause);
    expect(await published((a) => forward(a, choice, { ...agentInput, reviewsArtifact: true }))).toBe(0);
  });

  it("publishes no choice for a context ask or a publish gate, nor for a pause the run gave no facts for", async () => {
    expect(await published((a) => a.onInterrupt({}, agentInput.xRenderer, {}, agentInput.reviewTaskId, undefined, choice, { ...agentInput, asksForContext: true }))).toBe(0);
    expect(await published((a) => a.onInterrupt({}, agentInput.xRenderer, {}, agentInput.reviewTaskId, undefined, choice, { ...agentInput, publishGate: true }))).toBe(0);
    expect(await published((a) => a.onInterrupt({}, agentInput.xRenderer, {}, agentInput.reviewTaskId, undefined, choice))).toBe(0);
  });

  it("the grouped collection of the agent's inputs passes the ruling too", async () => {
    const grouped = "@cinatra-ai/agent-builder:grouped-setup-form";
    const schema = { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] };
    const setup = { reviewTaskId: `setup-${RUN}`, xRenderer: grouped };
    expect(await published((a) => a.onInterrupt(schema, grouped, {}, setup.reviewTaskId, undefined, undefined, { ...setup, reviewsArtifact: true }))).toBe(0);
    expect(await published((a) => a.onInterrupt(schema, grouped, {}, setup.reviewTaskId))).toBe(0);
    expect(await published((a) => a.onInterrupt(schema, grouped, {}, setup.reviewTaskId, undefined, undefined, setup))).toBe(3);
  });
});

describe("the shared mount asks core's ruling itself", () => {
  const mount = (reviewTaskId: string, pause: submit.PauseSurfaceFacts) =>
    render(
      <shared.GateSurfaceMount
        surface={{ kind: "choice", frames: choiceFrames(reviewTaskId) }}
        gate={{ reviewTaskId, xRenderer: pause.xRenderer, fieldName: null }}
        pause={pause}
        submitting={false}
        onSend={vi.fn()}
      />,
    );
  const drawn = () => document.querySelector("[data-a2ui-gate-surface]") !== null;

  it("an agent's data with a field named lifecycleCardRef keeps its picker", () => {
    // red-first-pin: an agent's data with a field named lifecycleCardRef keeps its picker
    const surfaces = { [id("wayflow-task-1")]: choiceFrames("wayflow-task-1") };
    const gate = { reviewTaskId: "wayflow-task-1", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: null };
    // The selector reads no value of the step; the mount reads core's facts.
    expect(shared.selectGateSurface({ runId: RUN, gate, surfaces })?.kind).toBe("choice");
    mount("wayflow-task-1", { ...agentInput, reviewTaskId: "wayflow-task-1" });
    expect(drawn()).toBe(true);
  });

  it("draws nothing for an artifact review, a context ask or a publish gate", () => {
    mount("wayflow-task-2", { ...agentInput, reviewTaskId: "wayflow-task-2", reviewsArtifact: true });
    expect(drawn()).toBe(false);
    cleanup();
    mount("wayflow-task-3", { ...agentInput, reviewTaskId: "wayflow-task-3", asksForContext: true });
    expect(drawn()).toBe(false);
    cleanup();
    mount("wayflow-task-4", { ...agentInput, reviewTaskId: "wayflow-task-4", publishGate: true });
    expect(drawn()).toBe(false);
  });
});

describe("pauseMayCarryStepSurface", () => {
  it("answers yes only for the agent's own input moment, a setup question included", () => {
    expect(submit.pauseMayCarryStepSurface(agentInput, "choice")).toBe(true);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, reviewTaskId: `setup-${RUN}` }, "groupedInputs")).toBe(true);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, asksForContext: true }, "choice")).toBe(false);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, reviewsArtifact: true }, "form")).toBe(false);
    expect(submit.pauseMayCarryStepSurface({ ...agentInput, publishGate: true }, "presentation")).toBe(false);
  });

  it("rules on every path the adapter publishes on: each is a surface of step data", () => {
    expect(Object.keys(submit.STEP_SURFACE_PATH_RULING).sort()).toEqual(["choice", "form", "groupedInputs", "midRunTranslator", "presentation"]);
    expect(Object.values(submit.STEP_SURFACE_PATH_RULING).every((v) => v === true)).toBe(true);
  });

  it("rules on every lifecycle card kind and moment, and only the agent input card and moment carry a surface", () => {
    expect(Object.keys(submit.STEP_SURFACE_CARD_RULING).sort()).toEqual([...LIFECYCLE_CARD_KINDS].sort());
    expect(Object.keys(submit.STEP_SURFACE_MOMENT_RULING).sort()).toEqual([...LIFECYCLE_MOMENTS].sort());
    expect(Object.entries(submit.STEP_SURFACE_CARD_RULING).filter(([, v]) => v).map(([k]) => k)).toEqual(["agent_hitl_screen"]);
    expect(Object.entries(submit.STEP_SURFACE_MOMENT_RULING).filter(([, v]) => v).map(([k]) => k)).toEqual(["hitl"]);
  });
});
