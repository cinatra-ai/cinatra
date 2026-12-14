// The answer of a plain input step's form surface (cinatra#5649) has the shape
// the step's schema asks for, the shape the generic schema form gives the same
// input: sent through the schema form's own payload builder, the approval is
// the schema form's, and the server's reading of a WayFlow answer records the
// values with the schema's types. The form asks exactly the fields the schema
// form asks. Made-up schemas only.
//
// red-first-expect: the form step compiler and its answer reader exist
import { describe, expect, it } from "vitest";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { readA2UiSurface, resolveA2UiAction } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Translator from "@cinatra-ai/agent-ui-protocol/choice-translator";

import { buildSchemaFieldGatePayload, readSchemaFieldGate, readWayflowSubmittedValues } from "../hitl-gate-submit";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<Partial<typeof Translator>> {
  const modulePath = "@cinatra-ai/agent-ui-protocol/choice-translator";
  const t = (await import(/* @vite-ignore */ modulePath).catch(() => ({}))) as Partial<typeof Translator>;
  expect(
    typeof t.translateFormStepToA2Ui === "function" && typeof t.readFormStepAnswer === "function",
    "the form step compiler and its answer reader exist",
  ).toBe(true);
  return t;
}

const RUN = "run-5649";
const NOW = "2026-12-14T00:00:00.000Z";
const SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", maxLength: 12 },
    weight: { type: "number", title: "Plinth weight", minimum: 1, maximum: 9 },
    keep: { type: "boolean", title: "Keep the plinth" },
    story: { type: "string", title: "Plinth story", format: "multiline" },
  },
  required: ["zorbel"],
};
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth note" } }, required: ["plinth"] };

/** A person's submit of the compiled form surface, as the surface reader resolves it, read back as the step's answer. */
async function answerOf(schema: unknown, typed: { path: string; value: unknown }[]) {
  const t = await load();
  const messages = t.translateFormStepToA2Ui!(`${RUN}:hitl:gate-1`, schema);
  expect(messages).not.toBeNull();
  const read = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
  if (!read.ok) throw new Error(read.reason);
  const action = resolveA2UiAction(read.model, "submit-btn", [], typed);
  if (!action.ok) throw new Error(action.reason);
  const answer = t.readFormStepAnswer!(schema, action);
  if (!answer.ok) throw new Error(answer.reason);
  return answer.answer;
}

describe("the form surface's answer is the schema form's answer", () => {
  it("the form asks exactly the fields the schema form asks, in the same order", async () => {
    const t = await load();
    const reading = readSchemaFieldGate(SCHEMA);
    expect(reading.kind).toBe("fields");
    expect(t.readFormStepSchema!(SCHEMA)!.map((f) => f.name)).toEqual((reading as { fields: string[] }).fields);
  });

  it("several fields: the approval equals the schema form's for the same input, and the server records the schema's types", async () => {
    const answer = await answerOf(SCHEMA, [
      { path: "/values/0", value: "plinth" },
      { path: "/values/1", value: "2.5" },
      { path: "/values/2", value: true },
      { path: "/values/3", value: "line one\nline two" },
    ]);
    const payload = buildSchemaFieldGatePayload({ schema: SCHEMA, next: answer, now: NOW });
    // The schema form gives a text as typed, a number parsed, a checkbox as a boolean.
    const schemaForm = buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", weight: 2.5, keep: true, story: "line one\nline two" }, now: NOW });
    expect(payload).toEqual(schemaForm);
    expect(readWayflowSubmittedValues(payload)).toEqual({ zorbel: "plinth", weight: 2.5, keep: true, story: "line one\nline two" });
  });

  it("blank optional fields are left out, as the schema form leaves them out", async () => {
    const answer = await answerOf(SCHEMA, [{ path: "/values/0", value: "plinth" }, { path: "/values/2", value: true }]);
    const payload = buildSchemaFieldGatePayload({ schema: SCHEMA, next: answer, now: NOW });
    expect(payload).toEqual(buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", keep: true }, now: NOW }));
    expect(readWayflowSubmittedValues(payload)).toEqual({ zorbel: "plinth", keep: true });
  });

  it("one text field: the text itself is the resume text, named by its field, as the schema form sends it", async () => {
    const answer = await answerOf(ONE_TEXT, [{ path: "/values/0", value: "{\"looks\":\"like json\"}" }]);
    const payload = buildSchemaFieldGatePayload({ schema: ONE_TEXT, next: answer, now: NOW });
    expect(payload).toEqual(buildSchemaFieldGatePayload({ schema: ONE_TEXT, next: { plinth: "{\"looks\":\"like json\"}" }, now: NOW }));
    expect(payload).toMatchObject({ userResponse: "{\"looks\":\"like json\"}", userResponseFieldName: "plinth" });
    expect(readWayflowSubmittedValues(payload)).toEqual({ plinth: "{\"looks\":\"like json\"}" });
  });
});
