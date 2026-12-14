// @vitest-environment jsdom
// THE SHARED MOUNT DRAWS A PLAIN INPUT STEP'S FORM SURFACE (cinatra#5649), as
// the chat run card holds it from the run stream. `selectGateSurface` takes a
// form surface only for a plain step of a run (the generic schema form's
// renderer, not a setup question) whose schema takes the form;
// `gateSurfaceAnswer` answers its submit with the approval the generic schema
// form sends for the same answer; `GateSurfaceMount` keeps typed text while the
// run stream hands on the same creation of the surface and starts a surface
// created again without it. Made-up steps only.
//
// red-first-expect: expected undefined to be 'form'
// red-first-expect: expected null to deeply equal
// red-first-expect: to be called 1 times
// red-first-pin: keeps typed text while the run stream hands on the same creation
// red-first-pin: starts a form surface created again without the typed text
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { buildSchemaFieldGatePayload } from "../hitl-gate-submit";
import * as shared from "../agent-hitl-screen-card";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

const RUN = "run-5649-form-mount";
const id = (reviewTaskId: string) => `${RUN}:hitl:${reviewTaskId}`;
const SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", maxLength: 12 },
    weight: { type: "number", title: "Plinth weight", minimum: 1, maximum: 9 },
    keep: { type: "boolean", title: "Keep the plinth" },
  },
  required: ["zorbel"],
};
/** The frames of a step's form surface; each call gives new frame objects, as a new creation does. */
const formFrames = (reviewTaskId: string, schema: unknown = SCHEMA) =>
  translateFormStepToA2Ui(id(reviewTaskId), schema)!.map((m) => readA2UiFrame(m, RUN));
const gate = (reviewTaskId: string, over: Partial<shared.GateSurfaceGate> = {}): shared.GateSurfaceGate => ({
  reviewTaskId,
  xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  fieldName: null,
  inputSchema: SCHEMA,
  ...over,
});

const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]");
const continueOf = (): HTMLButtonElement | undefined =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("[data-a2ui-gate-surface] button")).find((b) => b.textContent === "Continue");
const inputOf = (label: string): HTMLInputElement | null => {
  const l = Array.from(region()?.querySelectorAll("label") ?? []).find((x) => x.textContent?.startsWith(label));
  return l ? (document.getElementById(l.htmlFor) as HTMLInputElement | null) : null;
};

afterEach(() => cleanup());

describe("selectGateSurface takes a form surface", () => {
  it("for a plain step of a run whose schema takes the form, and for no other step", () => {
    const surfaces = { [id("wayflow-f")]: formFrames("wayflow-f"), [id(`setup-${RUN}`)]: formFrames(`setup-${RUN}`) };
    const picked = shared.selectGateSurface({ runId: RUN, gate: gate("wayflow-f"), surfaces });
    expect(picked?.kind).toBe("form");
    expect(picked?.frames).toBe(surfaces[id("wayflow-f")]);
    // A setup question, another renderer, a schema that takes no form, or no schema at hand: no surface.
    expect(shared.selectGateSurface({ runId: RUN, gate: gate(`setup-${RUN}`), surfaces })).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("wayflow-f", { xRenderer: "@example/zorbel:form" }), surfaces })).toBeUndefined();
    expect(
      shared.selectGateSurface({ runId: RUN, gate: gate("wayflow-f", { inputSchema: { type: "object", properties: { when: { type: "string", format: "date" } } } }), surfaces }),
    ).toBeUndefined();
    expect(shared.selectGateSurface({ runId: RUN, gate: gate("wayflow-f", { inputSchema: undefined }), surfaces })).toBeUndefined();
  });
});

describe("gateSurfaceAnswer for a form", () => {
  it("is the generic schema form's approval for the same answer, and leaves pending attachments", () => {
    const action = {
      name: "submit",
      context: { names: ["zorbel", "weight", "keep"] },
      fields: { "/values/0": "plinth", "/values/1": "", "/values/2": true },
    };
    const sent = shared.gateSurfaceAnswer({ surface: "form", gate: gate("wayflow-f"), action, pendingAttachments: [] });
    const payload = sent !== null && sent !== "refused" ? sent.payload : null;
    expect(payload).toEqual(
      buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", keep: true }, now: payload?.approvedAt as string }),
    );
    expect(sent !== null && sent !== "refused" ? sent.clearAttachmentsOnSuccess : null).toBe(false);
    expect(shared.gateSurfaceAnswer({ surface: "form", gate: gate("wayflow-f"), action: { ...action, context: { names: ["zorbel"] } }, pendingAttachments: [] })).toBe("refused");
  });
});

describe("GateSurfaceMount draws a form surface", () => {
  it("in the run card's field region, and hands the typed answer to the screen", async () => {
    const onSend = vi.fn();
    render(<shared.GateSurfaceMount surface={{ kind: "form", frames: formFrames("wayflow-f") }} gate={gate("wayflow-f")} submitting={false} onSend={onSend} />);
    expect(region()?.getAttribute("data-conformance-id")).toBe("hitl-screen-fields");
    await waitFor(() => expect(inputOf("Zorbel name")).toBeTruthy());
    fireEvent.change(inputOf("Zorbel name")!, { target: { value: "plinth" } });
    fireEvent.change(inputOf("Plinth weight")!, { target: { value: "3" } });
    await waitFor(() => expect(continueOf()!.disabled).toBe(false));
    fireEvent.click(continueOf()!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const send = onSend.mock.calls[0]![0] as { payload: Record<string, unknown>; clearAttachmentsOnSuccess: boolean };
    expect(send.payload).toEqual(
      buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", weight: 3, keep: false }, now: send.payload.approvedAt as string }),
    );
  });

  it("keeps typed text while the run stream hands on the same creation", async () => {
    const g = gate("wayflow-again");
    const frames = formFrames("wayflow-again");
    const draw = (f: unknown[]) => <shared.GateSurfaceMount surface={{ kind: "form", frames: f }} gate={g} submitting={false} onSend={vi.fn()} />;
    const view = render(draw(frames));
    await waitFor(() => expect(inputOf("Zorbel name")).toBeTruthy());
    fireEvent.change(inputOf("Zorbel name")!, { target: { value: "plinth" } });
    await waitFor(() => expect(inputOf("Zorbel name")!.value).toBe("plinth"));
    // The run stream hands the same frame objects on in a new list.
    view.rerender(draw([...frames]));
    expect(inputOf("Zorbel name")!.value).toBe("plinth");
  });

  it("starts a form surface created again without the typed text", async () => {
    const g = gate("wayflow-new");
    const draw = (f: unknown[]) => <shared.GateSurfaceMount surface={{ kind: "form", frames: f }} gate={g} submitting={false} onSend={vi.fn()} />;
    const view = render(draw(formFrames("wayflow-new")));
    await waitFor(() => expect(inputOf("Zorbel name")).toBeTruthy());
    fireEvent.change(inputOf("Zorbel name")!, { target: { value: "plinth" } });
    await waitFor(() => expect(inputOf("Zorbel name")!.value).toBe("plinth"));
    // Created again under the same id: the same frames, as new objects.
    view.rerender(draw(formFrames("wayflow-new")));
    await waitFor(() => expect(inputOf("Zorbel name")!.value).toBe(""));
  });
});
