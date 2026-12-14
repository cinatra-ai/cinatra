// The answer of a plain input step's form surface (cinatra#5649) has the shape
// the step's schema asks for, the shape the generic schema form gives the same
// input: sent through the schema form's own payload builder, the approval is
// the schema form's, and the server's reading of a WayFlow answer records the
// values with the schema's types. The form asks exactly the fields the schema
// form asks. Made-up schemas only.
//
// The two places the form's answer could differ from the schema form's are
// decided here: a box left as drawn (unticked) is sent as `false`, the answer
// it shows, where the schema form leaves an untouched box out (the receiving
// road takes a boolean `false` for a boolean property); and a text is held to
// the surface's text bound (2000 characters), also where its schema states no
// `maxLength`: its input takes no more, and the server's check refuses more.
// The browser and the server judge an answer by one rule, the value check of
// an input (a table of shared cases, below).
//
// red-first-expect: is not a function
// red-first-pin: the form asks exactly the fields the schema form asks
// red-first-pin: blank optional fields are left out
// red-first-pin: several fields: the approval equals the schema form's
// red-first-pin: one text field: the text itself is the resume text
import { describe, expect, it } from "vitest";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { a2uiFieldProblem, readA2UiSurface, resolveA2UiAction } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import type * as Translator from "@cinatra-ai/agent-ui-protocol/choice-translator";

import {
  buildFormSurfaceGatePayload,
  buildSchemaFieldGatePayload,
  formGateAnswerProblem,
  gateSchemaTakesFormSurface,
  readSchemaFieldGate,
  readWayflowSubmittedValues,
} from "../hitl-gate-submit";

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
    story: { type: "string", title: "Plinth story", format: "multiline", maxLength: 2000 },
  },
  required: ["zorbel"],
};
const ONE_TEXT = { type: "object", properties: { plinth: { type: "string", title: "Plinth note", maxLength: 2000 } }, required: ["plinth"] };

/** A person's submit of the compiled form surface, as the surface reader resolves it, read back as the step's answer. */
async function answerOf(schema: unknown, typed: { path: string; value: unknown }[]) {
  const t = await load();
  const messages = t.translateFormStepToA2Ui!(`${RUN}:hitl:gate-1`, schema);
  expect(messages).not.toBeNull();
  const read = readA2UiSurface(messages!.map((m) => readA2UiFrame(m, RUN)));
  if (!read.ok) throw new Error(read.reason);
  const action = resolveA2UiAction(read.model, "submit-btn", [], typed);
  if (!action.ok) throw new Error(action.reason);
  return t.readFormStepAnswer!(schema, action);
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

/** The pressed submit as the surface renderer reports it to the mount: its context and its inputs by value path. */
async function pressed(schema: unknown, typed: { path: string; value: unknown }[]) {
  const t = await load();
  const read = readA2UiSurface(t.translateFormStepToA2Ui!(`${RUN}:hitl:gate-1`, schema)!.map((m) => readA2UiFrame(m, RUN)));
  if (!read.ok) throw new Error(read.reason);
  const action = resolveA2UiAction(read.model, "submit-btn", [], typed);
  if (!action.ok) throw new Error(action.reason);
  return {
    name: action.name,
    context: Object.fromEntries(action.context.map((e) => [e.key, e.value])),
    fields: Object.fromEntries(action.fields.map((f) => [f.path, f.value])),
  };
}

describe("the form surface's send", () => {
  it("is the schema form's approval for the same answer; a box left unticked is sent as false", async () => {
    const action = await pressed(SCHEMA, [{ path: "/values/0", value: "plinth" }, { path: "/values/1", value: "3" }]);
    const payload = buildFormSurfaceGatePayload({ schema: SCHEMA, action, now: NOW });
    expect(payload).toEqual(buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", weight: 3, keep: false }, now: NOW }));
    expect(readWayflowSubmittedValues(payload)).toEqual({ zorbel: "plinth", weight: 3, keep: false });
    expect(formGateAnswerProblem(SCHEMA, payload)).toBeNull();
  });

  it("is nothing for a schema that takes no form, or an action that is not the form's submit", async () => {
    const action = await pressed(SCHEMA, [{ path: "/values/0", value: "plinth" }]);
    const dated = { type: "object", properties: { zorbel: { type: "string" }, when: { type: "string", format: "date" } } };
    expect(gateSchemaTakesFormSurface(SCHEMA)).toBe(true);
    expect(gateSchemaTakesFormSurface(dated)).toBe(false);
    expect(buildFormSurfaceGatePayload({ schema: dated, action })).toBeNull();
    expect(buildFormSurfaceGatePayload({ schema: SCHEMA, action: { ...action, name: "retry" } })).toBeNull();
    expect(buildFormSurfaceGatePayload({ schema: ONE_TEXT, action })).toBeNull();
  });
});

describe("the server's reading of a form step's approval", () => {
  it("takes the approval the schema form and the form surface send", () => {
    expect(formGateAnswerProblem(SCHEMA, buildSchemaFieldGatePayload({ schema: SCHEMA, next: { zorbel: "plinth", weight: 2.5, keep: true, story: "a\nb" }, now: NOW }))).toBeNull();
    expect(formGateAnswerProblem(ONE_TEXT, buildSchemaFieldGatePayload({ schema: ONE_TEXT, next: { plinth: "{\"looks\":\"like json\"}" }, now: NOW }))).toBeNull();
    // The schema form's own send on the run card: the answer itself, with no resume text.
    expect(formGateAnswerProblem(SCHEMA, { zorbel: "plinth" })).toBeNull();
  });

  it("refuses an answer that breaks the schema, or a resume text that is not the answer", () => {
    expect(formGateAnswerProblem(SCHEMA, { approved: true })).toBe('the answer to "Zorbel name" breaks its check: Required');
    expect(formGateAnswerProblem(SCHEMA, undefined)).toBe('the answer to "Zorbel name" breaks its check: Required');
    expect(formGateAnswerProblem(SCHEMA, { zorbel: "plinth", weight: 12 })).toBe('the answer to "Plinth weight" breaks its check: Enter a number from 1 to 9.');
    expect(formGateAnswerProblem(SCHEMA, { zorbel: "plinth", userResponse: "free text" })).toBe("the answer is not of the shape the step asks for");
    expect(formGateAnswerProblem(SCHEMA, { zorbel: "plinth", userResponse: JSON.stringify({ zorbel: "other" }) })).toBe("the answer is not of the shape the step asks for");
    expect(formGateAnswerProblem(SCHEMA, { zorbel: "plinth", userResponse: 7 })).toBe("the answer is not of the shape the step asks for");
  });

  it("reads nothing for a schema that takes no form", () => {
    expect(formGateAnswerProblem({ type: "object", properties: { when: { type: "string", format: "date" } }, required: ["when"] }, { userResponse: "free text" })).toBeNull();
  });
});

// ONE RULE ON BOTH SIDES. The browser holds the form's Continue on the surface
// reader's check of each input (`a2uiFieldProblem`); the server judges the
// approval it receives with the same function, through `formGateAnswerProblem`.
// For each typed input below, the server's verdict on what the screen sends
// (or, where the screen holds its Continue, on what a screen that did not hold
// it would send) is the browser's. A required text of spaces only is given on
// both sides: the catalogue's `required` is "not absent, null or empty".
const TABLE_SCHEMA = {
  type: "object",
  properties: {
    zorbel: { type: "string", title: "Zorbel name", minLength: 2, maxLength: 12 },
    mail: { type: "string", title: "Quill mail", format: "email", maxLength: 120 },
    weight: { type: "number", title: "Plinth weight", minimum: 1, maximum: 9 },
    keep: { type: "boolean", title: "Keep the plinth" },
  },
  required: ["zorbel", "weight"],
};
type Typed = [zorbel: string, mail: string, weight: string, keep: boolean];
const SHARED_CASES: [string, Typed][] = [
  ["every value within its checks", ["plinth", "quill@example.com", "3", true]],
  ["a required text left empty", ["", "", "3", false]],
  ["a required text of spaces only", ["   ", "", "3", false]],
  ["a text one short of its minimum", ["p", "", "3", false]],
  ["a text at its minimum", ["pl", "", "3", false]],
  ["a text at its maximum", ["plinthplinth", "", "3", false]],
  ["a text one past its maximum", ["plinthplinthp", "", "3", false]],
  ["a short text holding a line break", ["pl\nth", "", "3", false]],
  ["an address that is none", ["plinth", "not an address", "3", false]],
  ["an optional address left empty", ["plinth", "", "3", false]],
  ["a required number left empty", ["plinth", "", "", false]],
  ["a number below its range", ["plinth", "", "0.5", false]],
  ["a number above its range", ["plinth", "", "12", false]],
  ["a number at its bound", ["plinth", "", "9", false]],
  ["a number written with an exponent", ["plinth", "", "5e0", false]],
  ["a number that is none", ["plinth", "", "abc", false]],
];

type Node = { component: string; valuePath?: string; children?: Node[] };
const inputsOf = (n: Node): Node[] => (n.component === "Column" ? (n.children ?? []).flatMap(inputsOf) : n.valuePath !== undefined ? [n] : []);

describe("the browser and the server judge a form step's answer by one rule", () => {
  it.each(SHARED_CASES)("%s: the server's verdict is the browser's", async (_why, typed) => {
    const t = await load();
    const read = readA2UiSurface(t.translateFormStepToA2Ui!(`${RUN}:hitl:gate-1`, TABLE_SCHEMA)!.map((m) => readA2UiFrame(m, RUN)));
    if (!read.ok) throw new Error(read.reason);
    const inputs = inputsOf(read.model.root as Node);
    const browser = typed.map((v, i) => a2uiFieldProblem(inputs.find((n) => n.valuePath === `/values/${i}`) as never, v)).find((p) => p !== null) ?? null;

    let sent: unknown;
    if (browser === null) {
      const action = await pressed(TABLE_SCHEMA, typed.map((value, i) => ({ path: `/values/${i}`, value })));
      sent = buildFormSurfaceGatePayload({ schema: TABLE_SCHEMA, action, now: NOW });
      expect(sent, "the screen sends what it does not hold").not.toBeNull();
    } else {
      // What a screen that did not hold its Continue would send for the same input.
      const [zorbel, mail, weight, keep] = typed;
      const answer: Record<string, unknown> = { keep };
      if (zorbel !== "") answer.zorbel = zorbel;
      if (mail !== "") answer.mail = mail;
      if (weight !== "") answer.weight = Number(weight);
      try {
        sent = buildSchemaFieldGatePayload({ schema: TABLE_SCHEMA, next: answer, now: NOW });
      } catch {
        sent = answer;
      }
    }
    const server = formGateAnswerProblem(TABLE_SCHEMA, sent);
    expect(server === null, `browser: ${browser}; server: ${server}`).toBe(browser === null);
    if (browser !== null && (browser === "Required" || browser.startsWith("Enter"))) expect(server).toMatch(new RegExp(`${browser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  });
});
