import { describe, expect, it, vi } from "vitest";
import { FORM_NAMES_KEY, FORM_SUBMIT_EVENT, formPickKey, formValuePath } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "@cinatra-ai/agents/agent-builder-ids";
import { gateSurfaceAnswer } from "@cinatra-ai/agents/agent-hitl-screen-card";
import { carryGateAnswer, declaredDecisionRefusal, readSchemaFieldGateForm } from "@cinatra-ai/agents/hitl-gate-submit";
import { buildScreenSubmitValues } from "../lent-action-mcp";

vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: {} }));
vi.mock("../bound-turn-actor", () => ({}));
vi.mock("../bound-reference-resolver", () => ({}));
vi.mock("../lent-action-grant-store", () => ({}));
vi.mock("../../../../packages/agents/src/hitl-actions", () => ({}));
vi.mock("../../../../packages/agents/src/agent-hitl-screen-actions", () => ({}));
vi.mock("../../../../packages/agents/src/server-actions", () => ({}));

const now = "2026-01-01T00:00:00.000Z";
const gate = { reviewTaskId: "step-1", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID };
const approval = { approved: true, approvedAt: now };
const file = {
  artifactId: "file", representationRevisionId: "revision", digest: "sha256:x",
  mime: "text/plain", originKind: "upload" as const,
};
const fact = { type: "string", readOnly: true };
const decision = {
  type: "string",
  "x-required": true,
  oneOf: [{ const: "send", title: "Send" }, { const: "wait", title: "Wait" }],
};
const note = { type: "string", "x-multiline": true };

describe("submitting the same step by button and by message", () => {
  for (const withFact of [false, true]) {
    const facts = withFact ? { summary: fact } : {};
    const current = withFact ? { summary: "Shown only" } : {};
    for (const attachments of [[], [file]]) it.each([
      ["text", { type: "string" }, "42"],
      ["long text", note, "one\ntwo"],
      ["yes/no", { type: "boolean" }, false],
      ["list", { type: "array", items: { type: "string" } }, ["one", "two"]],
    ] as const)(`%s${withFact ? " with a fact" : ""}${attachments.length ? " and a file" : ""}`, async (_, field, value) => {
      const schema = { type: "object", properties: { ...facts, reply: field } };
      const payload = { reply: value };
      const button = carryGateAnswer({ ...gate, schema, payload, attachments, now });
      const asked = await buildScreenSubmitValues({
        ...gate, schema, fieldName: undefined, current, fills: [payload], attachments, now,
      });
      const text = typeof value === "string" ? value : JSON.stringify(payload);
      expect(asked).toEqual(button);
      expect(asked).toEqual({
        ...approval, ...payload,
        ...(typeof value === "string" ? { userResponseFieldName: "reply" } : {}),
        userResponse: attachments.length ? JSON.stringify({ text, attachments }) : text,
      });
    });
  }

  it("keeps the last fill, an unchanged answer and a file in a generic form", async () => {
    const schema = {
      type: "object",
      properties: { summary: fact, reply: { type: "string" }, note, ready: { type: "boolean" } },
    };
    const current = { summary: "Shown only", ready: false, note: "Draft" };
    const fills = [{ reply: "First" }, { reply: "Last", note: " " }];
    const button = carryGateAnswer({
      ...gate, schema, payload: { ...current, ...fills[1] }, attachments: [file], now,
    });
    const asked = await buildScreenSubmitValues({
      ...gate, schema, fieldName: undefined, current, fills, attachments: [file], now,
    });
    expect(asked).toEqual(button);
    expect(asked).toEqual({
      ...approval, reply: "Last", ready: false,
      userResponse: JSON.stringify({ text: '{"reply":"Last","ready":false}', attachments: [file] }),
    });
  });

  it.each([
    { count: 0, withNote: false, attachments: [] },
    { count: 0, withNote: false, attachments: [file] },
    { count: 1, withNote: false, attachments: [] },
    { count: 5, withNote: false, attachments: [file] },
    { count: 1, withNote: true, attachments: [file] },
  ])("decision with $count facts, note $withNote and files $attachments", async ({ count, withNote, attachments }) => {
    const names = Array.from({ length: count }, (_, i) => `fact${i}`);
    const facts = Object.fromEntries(names.map((name) => [name, fact]));
    const current = { ...Object.fromEntries(names.map((name) => [name, "Shown only"])), ...(withNote ? { note: "Keep" } : {}) };
    const schema = { type: "object", properties: { ...facts, ...(withNote ? { note } : {}), decision }, required: ["decision"] };
    const form = readSchemaFieldGateForm({ ...gate, schema, values: current })!;
    const button = gateSurfaceAnswer({
      surface: "form", form, gate: { ...gate, schema, values: current }, pendingAttachments: attachments, now,
      action: {
        name: FORM_SUBMIT_EVENT,
        context: { [FORM_NAMES_KEY]: form.fields.map((field) => field.name), [formPickKey(count)]: ["send"] },
        fields: withNote ? { [formValuePath(count + 1)]: "Keep" } : {},
      },
    });
    const asked = await buildScreenSubmitValues({
      ...gate, schema, fieldName: undefined, current, fills: [{ decision: "send" }], attachments, now,
    });
    if (!button || button === "refused") throw new Error("The button refused the answer");
    expect(asked).toEqual(button.payload);
    expect(asked).toEqual({
      ...approval, decision: "send", ...(withNote ? { note: "Keep" } : {}),
      userResponse: withNote
        ? JSON.stringify({ text: '{"decision":"send","note":"Keep"}', attachments })
        : '{"decision":"send"}',
    });
  });

  it.each([{ facts: {} }, { facts: { summary: fact } }])("a decision with a given value ($facts) keeps its field name", async ({ facts }) => {
    const schema = { type: "object", properties: { ...facts, decision }, required: ["decision"] };
    const current = { ...("summary" in facts ? { summary: "Shown only" } : {}), decision: "send" };
    expect(readSchemaFieldGateForm({ ...gate, schema, values: current })).toBeNull();
    const button = carryGateAnswer({ ...gate, schema, payload: current, now });
    const asked = await buildScreenSubmitValues({
      ...gate, schema, fieldName: undefined, current, fills: [], attachments: [file], now,
    });
    expect(asked).toEqual(button);
    expect(asked).toEqual({ ...approval, decision: "send", userResponse: '{"decision":"send"}' });
    expect(declaredDecisionRefusal(schema, asked!.userResponse as string, current)).toBeNull();
  });

  it("a fact alone leaves each path's unanswered payload unchanged", async () => {
    const schema = { type: "object", properties: { summary: fact } };
    const current = { summary: "Shown only" };
    expect(carryGateAnswer({ ...gate, schema, payload: {}, now })).toEqual({});
    expect(await buildScreenSubmitValues({
      ...gate, schema, fieldName: undefined, current, fills: [], attachments: [], now,
    })).toEqual({ ...approval, ...current, userResponse: JSON.stringify(current) });
  });

  it.each(["step:list-picker", "custom", gate.xRenderer])("keeps the existing submit for %s or setup", async (xRenderer) => {
    const setup = xRenderer === gate.xRenderer;
    const schema = { type: "object", properties: { reply: { type: "string" } } };
    const answer = { reply: "yes" };
    expect(await buildScreenSubmitValues({
      reviewTaskId: setup ? "setup-run-1" : gate.reviewTaskId, xRenderer, schema,
      fieldName: setup ? "reply" : undefined, current: {}, fills: [answer], attachments: [], now,
    })).toEqual(setup ? answer : { ...approval, ...answer, userResponse: JSON.stringify(answer) });
  });
});
