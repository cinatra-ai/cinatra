// The answer of a plain input step's form surface (cinatra#5649) is the one
// the generic schema form sends for the same input, and the server's check of
// a form step's approval refuses an answer of another shape or out of bounds,
// whichever screen sent it. Made-up schemas only.
//
// red-first-expect: expected undefined to be type of 'function'
import { describe, expect, it } from "vitest";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { readA2UiSurface, resolveA2UiAction } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Translator from "@cinatra-ai/agent-ui-protocol/choice-translator";
import type * as Submit from "../hitl-gate-submit";

// Loaded inside the tests so that this file still loads where an export does
// not exist yet; each test then fails by its assertion.
async function load(): Promise<{ t: Partial<typeof Translator>; s: Partial<typeof Submit> }> {
  const translatorPath = "@cinatra-ai/agent-ui-protocol/choice-translator";
  const submitPath = "../hitl-gate-submit";
  const t = (await import(/* @vite-ignore */ translatorPath).catch(() => ({}))) as Partial<typeof Translator>;
  const s = (await import(/* @vite-ignore */ submitPath).catch(() => ({}))) as Partial<typeof Submit>;
  expect(t.translateFormStepToA2Ui).toBeTypeOf("function");
  expect(s.buildFormSurfaceGatePayload).toBeTypeOf("function");
  return { t, s };
}

const RUN = "run-5649";
const NOW = "2026-12-11T00:00:00.000Z";
const SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", maxLength: 12 },
    count: { type: "integer", title: "Quill count", minimum: 1, maximum: 9 },
    keep: { type: "boolean", title: "Keep the plinth" },
    tint: { type: "string", title: "Quill tint", enum: ["amber", "slate"] },
  },
  required: ["zorbel"],
};
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth note" } }, required: ["plinth"] };

/** The action a person's submit of the form surface reports, as the renderer reports it. */
async function submitOf(schema: unknown, typed: { path: string; value: unknown }[], picks: { path: string; selected: string[] }[] = []) {
  const { t } = await load();
  const messages = t.translateFormStepToA2Ui!(`${RUN}:hitl:gate-1`, schema)!;
  const read = readA2UiSurface(messages.map((m) => readA2UiFrame(m, RUN)));
  if (!read.ok) throw new Error(read.reason);
  const resolved = resolveA2UiAction(read.model, "submit-btn", picks, typed);
  if (!resolved.ok) throw new Error(resolved.reason);
  return {
    name: resolved.name,
    context: Object.fromEntries(resolved.context.map((e) => [e.key, e.value])),
    fields: Object.fromEntries(resolved.fields.map((f) => [f.path, f.value])),
  };
}

describe("the form surface's answer is the schema form's answer", () => {
  it("several fields: the payload equals the schema form's for the same input", async () => {
    const { s } = await load();
    const action = await submitOf(SCHEMA, [{ path: "/values/0", value: "plinth" }, { path: "/values/1", value: "3" }, { path: "/values/2", value: true }], [{ path: "/values/3", selected: ["slate"] }]);
    const payload = s.buildFormSurfaceGatePayload!({ schema: SCHEMA, action, now: NOW });
    const schemaForm = s.buildSchemaFieldGatePayload!({ schema: SCHEMA, next: { zorbel: "plinth", count: 3, keep: true, tint: "slate" }, now: NOW });
    expect(payload).toEqual(schemaForm);
    expect(payload!.userResponse).toBe(JSON.stringify({ zorbel: "plinth", count: 3, keep: true, tint: "slate" }));
  });

  it("one text field: the text itself is the resume text, named by its field, as the schema form sends it", async () => {
    const { s } = await load();
    const action = await submitOf(ONE_TEXT, [{ path: "/values/0", value: "a quiet plinth" }]);
    const payload = s.buildFormSurfaceGatePayload!({ schema: ONE_TEXT, action, now: NOW });
    expect(payload).toEqual(s.buildSchemaFieldGatePayload!({ schema: ONE_TEXT, next: { plinth: "a quiet plinth" }, now: NOW }));
    expect(payload).toMatchObject({ userResponse: "a quiet plinth", userResponseFieldName: "plinth" });
  });

  it("left-blank optional fields are left out, as the schema form leaves them out", async () => {
    const { s } = await load();
    // The renderer always reports a bound pick, an empty one included.
    const action = await submitOf(SCHEMA, [{ path: "/values/0", value: "plinth" }], [{ path: "/values/3", selected: [] }]);
    const payload = s.buildFormSurfaceGatePayload!({ schema: SCHEMA, action, now: NOW });
    expect(payload!.userResponse).toBe(JSON.stringify({ zorbel: "plinth", keep: false }));
  });

  it("sends nothing for an action of another form, or a schema that takes no form surface", async () => {
    const { s } = await load();
    const action = await submitOf(SCHEMA, [{ path: "/values/0", value: "plinth" }], [{ path: "/values/3", selected: [] }]);
    expect(s.buildFormSurfaceGatePayload!({ schema: ONE_TEXT, action })).toBeNull();
    // The schema form's reading leaves the approval's own keys and hidden fields out; such a schema keeps the schema form.
    const own = { type: "object", properties: { approved: { type: "boolean" }, quill: { type: "string" } } };
    expect(s.gateSchemaTakesFormSurface!(own)).toBe(false);
    expect(s.gateSchemaTakesFormSurface!(SCHEMA)).toBe(true);
  });
});

describe("the server's check of a form step's approval", () => {
  it("accepts the schema form's and the surface's approvals", async () => {
    const { s } = await load();
    const several = s.buildSchemaFieldGatePayload!({ schema: SCHEMA, next: { zorbel: "plinth", count: 3, keep: false }, now: NOW });
    expect(s.formGateAnswerProblem!(SCHEMA, several)).toBeNull();
    const oneText = s.buildSchemaFieldGatePayload!({ schema: ONE_TEXT, next: { plinth: "{\"looks\":\"like json\"}" }, now: NOW });
    expect(s.formGateAnswerProblem!(ONE_TEXT, oneText)).toBeNull();
  });

  it("refuses a malformed or out-of-bounds answer, and a resume text that is not the answer", async () => {
    const { s } = await load();
    const ok = s.buildSchemaFieldGatePayload!({ schema: SCHEMA, next: { zorbel: "plinth", count: 3 }, now: NOW });
    const refused: unknown[] = [
      undefined,
      { approved: true },
      { ...ok, count: 12, userResponse: JSON.stringify({ zorbel: "plinth", count: 12 }) },
      { ...ok, count: "3", userResponse: JSON.stringify({ zorbel: "plinth", count: "3" }) },
      { ...ok, zorbel: "a much too long plinth", userResponse: JSON.stringify({ zorbel: "a much too long plinth", count: 3 }) },
      { ...ok, tint: "umber", userResponse: JSON.stringify({ zorbel: "plinth", count: 3, tint: "umber" }) },
      { ...ok, userResponse: JSON.stringify({ zorbel: "other", count: 3 }) },
      { ...ok, userResponse: "free text" },
      { ...ok, userResponse: JSON.stringify("plinth") },
    ];
    for (const values of refused) expect(s.formGateAnswerProblem!(SCHEMA, values)).not.toBeNull();
  });

  it("checks nothing for a gate whose schema takes no form surface", async () => {
    const { s } = await load();
    expect(s.formGateAnswerProblem!({ type: "object", properties: { when: { type: "string", format: "date" } }, required: ["when"] }, { userResponse: "free text" })).toBeNull();
  });
});
