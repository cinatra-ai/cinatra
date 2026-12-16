// @vitest-environment jsdom
// Two whole review steps, each as an agent declares one (cinatra#5851; Lifecycle
// cards V.1): read-only facts, a required exact-answer decision with its help
// sentence, and an optional long note. Read from the gate's schema and values,
// built as a surface, read by the surface reader, drawn, answered, and turned
// into the text the flow resumes with. A review asked again carries the sentence
// why its approve was refused as one more fact. Made-up agents and texts.
//
// red-first-expect: the review is drawn from what its step declares
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { readFormStepAnswer, translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_t, prop) => (prop === "__esModule" ? true : prop === "then" || typeof prop === "symbol" ? undefined : StubIcon),
    has: () => true,
    ownKeys: () => ["ArrowRight", "Check", "CheckIcon", "CircleAlert", "default"],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: StubIcon }),
  });
});

import { Button } from "@/components/ui/button";
import { A2UiSurfaceRenderer, type A2UiSurfaceAction } from "../a2ui-surface-renderer";
import { buildSchemaFieldGatePayload, readSchemaFieldGateForm } from "../hitl-gate-submit";

const RUN = "run-5851-review";
const TASK = "wayflow-gate-5851";
const HELP = "Approve this step, send it back, or stop the run.";
const fact = (title: string) => ({ type: "string", title, readOnly: true });
const review = (facts: Record<string, string>, approve: string) => ({
  type: "object",
  properties: {
    ...Object.fromEntries(Object.entries(facts).map(([name, title]) => [name, fact(title)])),
    decision: {
      type: "string",
      title: "Decision",
      oneOf: [
        { const: "approve", title: approve },
        { const: "revise", title: "Send it back" },
        { const: "reject", title: "Stop the run" },
      ],
      "x-required": true,
      description: HELP,
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["decision"],
});

// A plan to approve: prose, a list of addresses, a JSON text on one line, instructions.
const PLAN = review(
  { plan: "Plan", pagesText: "Pages to read", shapeText: "Shape (JSON)", stepsText: "Instructions", problem: "Why this plan cannot be approved" },
  "Approve the plan",
);
const PLAN_VALUES = {
  plan: "Read the two pages.\n\n  Then compare them.",
  pagesText: "https://example.test/a\nhttps://example.test/b",
  shapeText: JSON.stringify({ type: "object", properties: { name: { type: "string" } } }),
  stepsText: "Keep the names as written.",
  // A value the step does not give reaches the host as null.
  problem: null,
};
// A result to approve: a name, its entries one per line, what failed, the runs it started.
const RESULT = review(
  { resultName: "Name", entriesText: "Entries", failuresText: "What failed", runsText: "Runs started", problem: "Why this cannot be created" },
  "Create it",
);
const RESULT_VALUES = { resultName: "Spring plinths", entriesText: "Ada Plinth\nBea Quill\n… and 3 more", failuresText: null, runsText: "reader — done — run-1", problem: null };

afterEach(() => cleanup());

function draw(schema: unknown, values: unknown, onAction: (a: A2UiSurfaceAction) => void = vi.fn()) {
  const step = readSchemaFieldGateForm({ schema, values, reviewTaskId: TASK });
  expect(step, "the review is drawn from what its step declares").not.toBeNull();
  const messages = translateFormStepToA2Ui(`${RUN}:hitl:${TASK}`, step!);
  expect(messages, "the review is drawn from what its step declares").not.toBeNull();
  render(
    <A2UiSurfaceRenderer
      frames={messages!.map((m) => readA2UiFrame(m, RUN))}
      onAction={onAction}
      disabled={false}
      floor={({ held, press }) => (
        <Button type="button" data-action="submit-hitl-screen" disabled={held} onClick={press}>
          Continue
        </Button>
      )}
    />,
  );
  expect(document.querySelector('[data-a2ui-surface="unavailable"]'), "the review is drawn from what its step declares").toBeNull();
  return step!;
}
const cont = () => document.querySelector<HTMLButtonElement>('[data-action="submit-hitl-screen"]')!;
/** The text drawn under a fact's label, in the fact's own group. */
const factText = (label: string) => screen.getByText(label).nextElementSibling!;

/** Answers the drawn review and gives the payload the gate resumes with. */
function answer(schema: unknown, values: unknown, pick: string, note = "") {
  const onAction = vi.fn();
  const step = draw(schema, values, onAction);
  expect(cont().disabled, "nothing is chosen for the person").toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: pick }));
  if (note !== "") fireEvent.change(screen.getByRole("textbox", { name: "Note" }), { target: { value: note } });
  fireEvent.click(cont());
  const action = onAction.mock.calls[0]![0] as A2UiSurfaceAction;
  const read = readFormStepAnswer(step, {
    name: action.name,
    context: Object.entries(action.context).map(([key, value]) => ({ key, value })),
    fields: Object.entries(action.fields ?? {}).map(([path, value]) => ({ path, value })),
  });
  if (!read.ok) throw new Error(read.reason);
  return buildSchemaFieldGatePayload({ schema, next: read.answer, now: "t" });
}

describe("a review step as its agent declares it", () => {
  it.each([
    ["a plan", PLAN, PLAN_VALUES, ["Plan", "Pages to read", "Shape (JSON)", "Instructions"], ["Why this plan cannot be approved"]],
    ["a result", RESULT, RESULT_VALUES, ["Name", "Entries", "Runs started"], ["What failed", "Why this cannot be created"]],
  ] as const)("draws %s: each fact given, then the decision with its help, then the note", (_what, schema, values, drawn, absent) => {
    draw(schema, values);
    const given = Object.values(values).filter((v) => v !== null);
    expect(drawn.map((label) => factText(label).textContent)).toEqual(given);
    for (const label of absent) expect(screen.queryByText(label)).toBeNull();
    // The facts are text: the note is the one text input.
    expect(screen.getAllByRole("textbox")).toEqual([screen.getByRole("textbox", { name: "Note" })]);
    const group = screen.getByRole("radiogroup", { name: "Decision" });
    expect(within(group).getAllByRole("radio").map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "false"]);
    const order = [screen.getByText(drawn.at(-1)!), screen.getByText("Decision"), group, screen.getByText(HELP), screen.getByRole("textbox", { name: "Note" })];
    for (let i = 1; i < order.length; i++) expect(order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps a fact's lines and spaces, breaks a long word, and sets its label close over it", () => {
    draw(PLAN, PLAN_VALUES);
    const value = factText("Plan");
    expect(value.className.split(" ")).toEqual(expect.arrayContaining(["whitespace-pre-wrap", "wrap-anywhere"]));
    expect(value.parentElement!.className).toContain("gap-1");
  });

  it.each([
    ["Approve the plan", "", { decision: "approve" }],
    ["Send it back", "Fewer pages", { decision: "revise", note: "Fewer pages" }],
    ["Stop the run", "", { decision: "reject" }],
  ])("resumes the flow with exactly the chosen value: %s", (pick, note, expected) => {
    const payload = answer(PLAN, PLAN_VALUES, pick, note);
    // The flow's text, whole: no fact and no bookkeeping key in it.
    expect(payload.userResponse).toBe(JSON.stringify(expected));
  });

  it("asks a refused approve again: the sentence is drawn and nothing is chosen", () => {
    const sentence = "The entries are too many to show here in full, so this cannot be created.";
    draw(RESULT, { ...RESULT_VALUES, problem: sentence });
    expect(factText("Why this cannot be created").textContent).toBe(sentence);
    expect(screen.getAllByRole("radio").every((r) => r.getAttribute("aria-checked") === "false")).toBe(true);
    expect((screen.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement).value).toBe("");
    expect(cont().disabled).toBe(true);
  });
});

describe("a long fact", () => {
  const withEntries = (entriesText: string) => ({ ...RESULT_VALUES, entriesText });

  it("is drawn whole up to 2000 characters, an emoji counted as one", () => {
    for (const text of ["x".repeat(2000), "\u{1F600}".repeat(2000)]) {
      draw(RESULT, withEntries(text));
      expect(factText("Entries").textContent).toBe(text);
      cleanup();
    }
  });

  it("is drawn with line breaks for each way a line ends", () => {
    draw(RESULT, withEntries("one\r\ntwo\rthree"));
    expect(factText("Entries").textContent).toBe("one\ntwo\nthree");
  });

  it("is never cut: above the bound the step gives no surface", () => {
    for (const text of ["x".repeat(2001), "\u{1F600}".repeat(2001)]) {
      const step = readSchemaFieldGateForm({ schema: RESULT, values: withEntries(text), reviewTaskId: TASK });
      expect(translateFormStepToA2Ui(`${RUN}:hitl:${TASK}`, step!)).toBeNull();
    }
  });
});
