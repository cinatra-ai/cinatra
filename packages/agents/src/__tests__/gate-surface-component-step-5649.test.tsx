// @vitest-environment jsdom
// A STEP'S CUSTOM COMPONENT SURFACE IS DRAWN THROUGH THE SHARED MOUNT AND ITS
// ANSWER IS CHECKED ON THE SERVER (cinatra#5649). The surface the component step
// compiler publishes for a plain input step of a run is taken by
// `selectGateSurface` as the step's form (its one value the schema's one
// property), answered with the approval the generic schema form sends for the
// same value, and judged on the server (`publishedFormAnswerProblem`) by the
// form step's check and the component's own checks with the properties the
// surface showed. Made-up steps, with the product's LabelledValuePick.
//
// red-first-expect: expected undefined to be 'form'
// red-first-pin: answers the component's value with the generic schema form's approval
// red-first-pin: the shared mount draws it in the run card's field region
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateComponentStepToA2Ui, translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildSchemaFieldGatePayload, publishedFormAnswerProblem } from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const RUN = "run-5649-component-mount";
const TASK = "wayflow-c";
const id = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
const SCHEMA = { type: "object", properties: { plinth: { type: "string", title: "Plinth" } } };
const DECLARATION = {
  name: "LabelledValuePick",
  props: { label: "Which plinth?", options: [{ value: "p-1", label: "Amber plinth" }, { value: "p-2", label: "Slate plinth" }] },
};
/** The frames of the step's component surface, as the run stream hands them on. */
const componentFrames = (reviewTaskId = TASK) => translateComponentStepToA2Ui(id(reviewTaskId), DECLARATION, SCHEMA)!.map((m) => readA2UiFrame(m, RUN));
const gate = (over: Partial<shared.GateSurfaceGate> = {}): shared.GateSurfaceGate => ({
  reviewTaskId: TASK,
  xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  fieldName: null,
  inputSchema: SCHEMA,
  ...over,
});
const submit = (value: string | number) => ({ name: "submit", context: { names: ["plinth"] }, fields: { "/values/0": value } });
const continueOf = (): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("[data-a2ui-gate-surface] button")).find((b) => b.textContent === "Continue");

afterEach(() => cleanup());

describe("selectGateSurface takes a step's custom component surface as its form", () => {
  it("for a plain step of a run whose schema takes the form, and for no other step", () => {
    const surfaces = { [id(TASK)]: componentFrames(), [id(`setup-${RUN}`)]: componentFrames(`setup-${RUN}`) };
    const picked = shared.selectGateSurface({ runId: RUN, gate: gate(), surfaces });
    expect(picked?.kind).toBe("form");
    expect(picked?.frames).toBe(surfaces[id(TASK)]);
    expect(shared.selectGateSurface({ runId: RUN, gate: gate({ reviewTaskId: `setup-${RUN}` }), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate({ xRenderer: "@example/zorbel:plinth" }), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate({ inputSchema: undefined }), surfaces })).toBeUndefined();
  });

  it("answers the component's value with the generic schema form's approval", () => {
    const sent = shared.gateSurfaceAnswer({ surface: "form", gate: gate(), action: submit("p-2"), pendingAttachments: [] });
    const payload = sent !== null && sent !== "refused" ? sent.payload : null;
    expect(payload).toEqual(buildSchemaFieldGatePayload({ schema: SCHEMA, next: { plinth: "p-2" }, now: payload?.approvedAt as string }));
    expect(shared.gateSurfaceAnswer({ surface: "form", gate: gate(), action: submit(7), pendingAttachments: [] })).toBe("refused");
  });

  it("the shared mount draws it in the run card's field region and sends the step's answer", async () => {
    const onSend = vi.fn();
    render(<shared.GateSurfaceMount surface={{ kind: "form", frames: componentFrames() }} gate={gate()} submitting={false} onSend={onSend} />);
    await waitFor(() => expect(document.body.textContent).toContain("Which plinth?"));
    await waitFor(() => expect(continueOf()?.disabled).toBe(false));
    fireEvent.click(continueOf()!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const send = onSend.mock.calls[0]![0] as { payload: Record<string, unknown> };
    expect(send.payload).toEqual(buildSchemaFieldGatePayload({ schema: SCHEMA, next: {}, now: send.payload.approvedAt as string }));
  });
});

describe("the server checks the answer to a step's custom component surface", () => {
  const stored = { inputSchema: SCHEMA };
  const answer = (plinth: unknown) => ({ plinth, userResponse: plinth });

  it("by the component's checks with the properties the surface showed", () => {
    const surface = { frames: componentFrames() };
    expect(publishedFormAnswerProblem(stored, surface, answer("p-2"))).toBeNull();
    expect(publishedFormAnswerProblem(stored, surface, {})).toBeNull();
    expect(publishedFormAnswerProblem(stored, surface, answer("p-9"))).toBe("the pick is none of the given options");
    expect(publishedFormAnswerProblem(stored, surface, answer("p".repeat(200)))).toBe("the value is not a value its schema accepts");
  });

  it("by the form step's check, and fails closed without the step's question or for a schema the compiler would not compile", () => {
    const surface = { frames: componentFrames() };
    expect(publishedFormAnswerProblem(stored, surface, { plinth: "p-2", userResponse: "another text" })).toBe("the answer is not of the shape the step asks for");
    expect(publishedFormAnswerProblem(null, surface, answer("p-2"))).toBe("the step's question cannot be read to check the answer; try again");
    expect(publishedFormAnswerProblem("unreadable", surface, answer("p-2"))).toBe("the step's question cannot be read to check the answer; try again");
    const two = { type: "object", properties: { plinth: { type: "string" }, other: { type: "string" } } };
    expect(publishedFormAnswerProblem({ inputSchema: two }, surface, answer("p-2"))).toBe("the answer is not of the shape the step asks for");
  });

  it("a form surface is judged as before, by the form step's check only", () => {
    // red-first-pin: a form surface is judged as before
    const frames = translateFormStepToA2Ui(id(TASK), SCHEMA)!.map((m) => readA2UiFrame(m, RUN));
    expect(publishedFormAnswerProblem(stored, { frames }, answer("p-9"))).toBeNull();
  });
});
