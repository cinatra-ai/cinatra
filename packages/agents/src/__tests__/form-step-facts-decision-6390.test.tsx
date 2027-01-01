// @vitest-environment jsdom
// A paused step's declared form with read-only facts, one decision and a note
// (cinatra#6390), checked against two real review declarations of a flow agent
// (copied below as fixture data under made-up names). The gate's schema reader
// takes a string with `readOnly: true` as a fact and a string with `oneOf`
// answers and `x-required: true` as the decision; the form builder draws the
// facts in order, the decision with its declared answers and the note; the step
// card's shared mount draws the form for such a step and answers with the
// decision and the note only. Whether an approve fits the facts shown (a
// `problem` fact) is the agent's business: core adds no rule.
//
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readA2UiFrame, a2uiGateSurfaceId } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui, type FormStepEntry } from "@cinatra-ai/agent-ui-protocol/choice-translator";

vi.mock("../hitl-actions", () => ({ approveReviewTask: vi.fn(async () => ({ ok: true })) }));
vi.mock("../agent-hitl-screen-actions", () => ({ getAgentHitlScreenStateAction: vi.fn(async () => null) }));
vi.mock("../server-actions", () => ({ getFieldRendererContextForAgentBuilderAction: vi.fn(async () => null) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));

import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import * as card from "../agent-hitl-screen-card";
import * as gateSubmit from "../hitl-gate-submit";

const RUN = "run-6390-review";

afterEach(() => cleanup());

// The two review declarations as the agent declares them (`inputMessageSchema`
// of its two review gates), built fresh for each test.
const planReviewDeclaration = () => ({
  type: "object",
  properties: {
    plan: { type: "string", title: "Plan", readOnly: true },
    seedUrlsText: { type: "string", title: "Seed pages", readOnly: true },
    outputSchemaText: { type: "string", title: "Scrape schema (JSON Schema)", readOnly: true },
    instructionsText: { type: "string", title: "Instructions for the scrape", readOnly: true },
    problem: { type: "string", title: "Why this plan cannot be approved", readOnly: true },
    decision: {
      type: "string",
      title: "Decision",
      oneOf: [
        { const: "approve", title: "Approve the plan" },
        { const: "revise", title: "Send it back for revision" },
        { const: "reject", title: "Reject the run" },
      ],
      "x-required": true,
      description: "Approve this step, send it back for revision, or reject the run.",
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["decision"],
});
const memberListReviewDeclaration = () => ({
  type: "object",
  properties: {
    listName: { type: "string", title: "List name", readOnly: true },
    membersText: { type: "string", title: "Members", readOnly: true },
    failuresText: { type: "string", title: "What could not be collected", readOnly: true },
    dispatchedRunsText: { type: "string", title: "Runs this curation dispatched", readOnly: true },
    problem: { type: "string", title: "Why this list cannot be created", readOnly: true },
    decision: {
      type: "string",
      title: "Decision",
      oneOf: [
        { const: "approve", title: "Create the list" },
        { const: "revise", title: "Send it back for revision" },
        { const: "reject", title: "Reject the run" },
      ],
      "x-required": true,
      description: "Approve this step, send it back for revision, or reject the run.",
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["decision"],
});

const shape = (f: FormStepEntry) => [f.name, f.kind, f.label, f.required, f.seed, f.kind === "decision" ? f.options.map((o) => [o.value, o.label]) : null];

describe("the two real review declarations, read and built", () => {
  it("the plan review: its facts in order, the decision with its declared answers, then the note", () => {
    const values = { plan: "Collect the members", seedUrlsText: "https://a.example\nhttps://b.example", outputSchemaText: '{"type":"object"}', instructionsText: "Only names", problem: "" };
    const step = gateSubmit.readSchemaFieldGateForm({ schema: planReviewDeclaration(), values, reviewTaskId: "wayflow-plan-1" });
    expect(step, "the declared form is read").not.toBeNull();
    const answers = [["approve", "Approve the plan"], ["revise", "Send it back for revision"], ["reject", "Reject the run"]];
    expect(step!.heading).toBeNull();
    expect(step!.fields.map(shape)).toEqual([
      ["plan", "fact", "Plan", false, "Collect the members", null],
      ["seedUrlsText", "fact", "Seed pages", false, "https://a.example\nhttps://b.example", null],
      ["outputSchemaText", "fact", "Scrape schema (JSON Schema)", false, '{"type":"object"}', null],
      ["instructionsText", "fact", "Instructions for the scrape", false, "Only names", null],
      ["problem", "fact", "Why this plan cannot be approved", false, "", null],
      ["decision", "decision", "Decision", true, null, answers],
      ["note", "longText", "Note", false, null, null],
    ]);
    expect(translateFormStepToA2Ui(a2uiGateSurfaceId(RUN, "wayflow-plan-1"), step!)).not.toBeNull();
  });

  it("the member list review: its facts in order, the decision with its declared answers, then the note", () => {
    const values = { listName: "Made-up list", membersText: "Ada Plinth\nBea Quill", failuresText: "", dispatchedRunsText: "run-a", problem: "" };
    const step = gateSubmit.readSchemaFieldGateForm({ schema: memberListReviewDeclaration(), values, reviewTaskId: "wayflow-list-1" });
    expect(step, "the declared form is read").not.toBeNull();
    expect(step!.fields.map((f) => [f.name, f.kind])).toEqual([
      ["listName", "fact"],
      ["membersText", "fact"],
      ["failuresText", "fact"],
      ["dispatchedRunsText", "fact"],
      ["problem", "fact"],
      ["decision", "decision"],
      ["note", "longText"],
    ]);
    const decision = step!.fields[5]!;
    expect(decision.kind === "decision" ? decision.options.map((o) => o.label) : null).toEqual(["Create the list", "Send it back for revision", "Reject the run"]);
  });

  it("gives no form where a fact is no text or a decision is not plainly declared", () => {
    const read = (mutate: (s: ReturnType<typeof planReviewDeclaration>) => void, values: Record<string, unknown> = {}) => {
      const schema = planReviewDeclaration();
      mutate(schema);
      return gateSubmit.readSchemaFieldGateForm({ schema, values, reviewTaskId: "wayflow-plan-1" });
    };
    expect(read(() => {}, { plan: ["a list"] })).toBeNull();
    expect(read(() => {}, { decision: "approve" })).toBeNull();
    expect(read((s) => void ((s.properties.plan as Record<string, unknown>).readOnly = false))).toBeNull();
    expect(read((s) => void ((s.properties.decision as Record<string, unknown>)["x-required"] = false))).toBeNull();
    expect(read((s) => void ((s.properties.decision.oneOf[0] as Record<string, unknown>).description = "x"))).toBeNull();
  });
});

describe("the declared form drawn for the paused step, and its answer", () => {
  const TASK = "wayflow-list-2";
  function mount(onSend: (send: { payload: Record<string, unknown> }) => void, problem: string) {
    const values = { listName: "Made-up list", membersText: "Ada Plinth\nBea Quill", failuresText: "", dispatchedRunsText: "", problem };
    const schema = memberListReviewDeclaration();
    const step = gateSubmit.readSchemaFieldGateForm({ schema, values, reviewTaskId: TASK })!;
    const frames = translateFormStepToA2Ui(a2uiGateSurfaceId(RUN, TASK), step)!.map((m) => readA2UiFrame(m, RUN));
    const gate = { reviewTaskId: TASK, xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, fieldName: null, inputSchema: schema, currentValues: values };
    const surface = card.selectGateSurface({ runId: RUN, gate, surfaces: { [a2uiGateSurfaceId(RUN, TASK)]: frames } });
    expect(surface?.kind, "the form that asks a decision is the step's surface").toBe("form");
    render(<card.GateSurfaceMount surface={surface!} gate={gate} submitting={false} onSend={onSend} />);
    return schema;
  }
  const region = () => document.querySelector<HTMLElement>("[data-a2ui-gate-surface]")!;
  const continueOf = () => Array.from(region().querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Continue");
  const optionOf = (label: string) => document.getElementById(Array.from(region().querySelectorAll("label")).find((l) => l.textContent === label)!.htmlFor)!;

  it("draws the facts as text with no input, holds Continue until one answer is picked, and sends the decision and the note only", async () => {
    const onSend = vi.fn();
    const schema = mount(onSend, "");
    expect(region().textContent).toContain("Members");
    const members = Array.from(region().querySelectorAll("p")).find((p) => p.textContent === "Ada Plinth\nBea Quill")!;
    expect(members.className).toContain("whitespace-pre-line");
    expect(region().querySelectorAll("textarea").length).toBe(1);
    expect(region().querySelectorAll("input[type='text']").length).toBe(0);
    await waitFor(() => expect(continueOf()).toBeTruthy());
    expect(continueOf()!.disabled).toBe(true);
    fireEvent.click(optionOf("Send it back for revision"));
    fireEvent.change(region().querySelector("textarea")!, { target: { value: "Ask for a shorter name" } });
    await waitFor(() => expect(continueOf()!.disabled).toBe(false));
    fireEvent.click(continueOf()!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const payload = onSend.mock.calls[0]![0].payload as Record<string, unknown>;
    expect(JSON.parse(payload.userResponse as string)).toEqual({ decision: "revise", note: "Ask for a shorter name" });
    expect(payload).not.toHaveProperty("membersText");
    // The server's check of the declared decision takes this answer.
    expect(gateSubmit.declaredDecisionRefusal(schema, payload.userResponse as string)).toBeNull();
  });

  it("sends an approve while a problem fact is shown: whether it fits is the agent's business", async () => {
    const onSend = vi.fn();
    const schema = mount(onSend, "The members cannot be read.");
    expect(region().textContent).toContain("The members cannot be read.");
    fireEvent.click(optionOf("Create the list"));
    await waitFor(() => expect(continueOf()!.disabled).toBe(false));
    fireEvent.click(continueOf()!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const payload = onSend.mock.calls[0]![0].payload as Record<string, unknown>;
    expect(JSON.parse(payload.userResponse as string)).toEqual({ decision: "approve" });
    expect(gateSubmit.declaredDecisionRefusal(schema, payload.userResponse as string)).toBeNull();
  });
});

describe("the server's check of a declared decision", () => {
  it("refuses an answer of spaces only, one that is not declared, and none, and takes exactly a declared one", () => {
    expect(typeof gateSubmit.declaredDecisionRefusal, "the server checks a declared decision").toBe("function");
    const send = (answer: Record<string, unknown>) => JSON.stringify(answer);
    const refusal = (text: string | null) => gateSubmit.declaredDecisionRefusal(planReviewDeclaration(), text);
    expect(refusal(send({ decision: "approve", note: "fine" }))).toBeNull();
    expect(refusal(send({ decision: "   " }))).toBe('"decision" is not one of its declared answers');
    expect(refusal(send({ decision: "approve " }))).toBe('"decision" is not one of its declared answers');
    expect(refusal(send({ decision: "maybe" }))).toBe('"decision" is not one of its declared answers');
    expect(refusal(send({ decision: ["approve"] }))).toBe('"decision" is not one of its declared answers');
    expect(refusal(send({ note: "no decision" }))).toBe('"decision" has no answer');
    expect(refusal(null)).toBe('"decision" has no answer');
    // The approval marker or a plain note is what the flow then receives: no decision.
    expect(refusal("[Approved by operator]")).toBe('"decision" has no answer');
    // An answer inside another text is not an answer: the text is read as it is (cinatra#7570).
    const nested = JSON.stringify({ text: JSON.stringify({ decision: "reject" }), attachments: [] });
    expect(refusal(nested)).toBe('"text" is not a declared property of this step');
    // A declared answer of spaces only is never an answer.
    const blankDeclared = planReviewDeclaration();
    blankDeclared.properties.decision.oneOf.push({ const: " ", title: "Abstain" });
    expect(gateSubmit.declaredDecisionRefusal(blankDeclared, send({ decision: " " }))).toBe('"decision" is not one of its declared answers');
    // A step that declares no answers is not this check's.
    expect(gateSubmit.declaredDecisionRefusal({ type: "object", properties: { note: { type: "string" } } }, send({ note: "x" }))).toBeNull();
  });
});
