// Every message core's A2UI translators emit is valid under the upstream
// package's own checks of the spec the copy states (cinatra#5293): its message
// schema, its basic catalog's strict payload validator for each component,
// and no binding of an older spec (upstreamMessageProblems). Made-up inputs,
// one per state each translator has.
//
// red-first-expect: the translator's messages are valid under the upstream checks
import { describe, expect, it } from "vitest";
import { installedUpstreamFolder, upstreamMessageProblems } from "./upstream-spec-support";
import { translateHintToA2UiMessages, translateSetupGroupToA2UiMessages } from "../a2ui-translator";
import {
  translateChoiceGateToA2Ui,
  translateChoiceStepToA2Ui,
  translateFormStepToA2Ui,
  type ChoiceGateInput,
  type ChoiceStepDeclaration,
  type FormStep,
} from "../a2ui-choice-translator";
import type { A2UiMessage } from "../a2ui-messages";

const SID = "run-7:hitl:task-1";
const rows = [
  { id: "q-1", title: "Zorbel one", detail: "Plinth note" },
  { id: "q-2", title: "Zorbel two" },
];
const gate: ChoiceGateInput = {
  surfaceId: SID,
  question: "Pick the zorbels?",
  rows,
  selection: "several",
  minSelected: 1,
  emptyText: "No zorbels here.",
  read: "ok",
  submitAction: { name: "go", label: "Go on" },
};
const declaration: ChoiceStepDeclaration = {
  rowsFrom: "zorbels",
  selection: "one",
  minSelected: 1,
  question: "Which zorbel?",
  submitLabel: "Go on",
  emptyText: "No zorbels here.",
  errorText: "The zorbels could not be read.",
};
const form: FormStep = {
  heading: "Plinth check",
  description: "Read the fact and answer.",
  fields: [
    { name: "fact", kind: "fact", label: "Plinth", description: null, required: false, seed: "Known plinth" },
    { name: "name", kind: "shortText", label: "Zorbel name", description: "As written on the plinth.", required: true, seed: null },
    { name: "note", kind: "longText", label: "Note", description: null, required: false, seed: "A line\nand another" },
    { name: "keep", kind: "boolean", label: "Keep the plinth", description: null, required: false, seed: false },
    { name: "pick", kind: "decision", label: "Which way?", description: null, required: true, seed: null, options: [{ value: "a", label: "Left" }, { value: "b", label: "Right" }] },
  ],
};

const outputs: [string, () => A2UiMessage[]][] = [
  ["the contacts table hint", () => translateHintToA2UiMessages(SID, { type: "contacts_table", columns: ["name", "mail"], rows: [{ name: "Z", mail: "z@example.com" }], title: "Zorbels" })],
  ["the card list hint", () => translateHintToA2UiMessages(SID, { type: "card_list", items: [{ title: "Z", description: "A zorbel" }], title: "Zorbels" })],
  ["the text sections hint", () => translateHintToA2UiMessages(SID, { type: "text_sections", sections: [{ heading: "One", body: "Plinth" }], title: "Zorbels" })],
  ["the grouped setup form", () => translateSetupGroupToA2UiMessages(SID, { properties: { name: { type: "string", title: "Name" }, count: { type: "integer" }, hidden: { type: "string", "x-hidden": true } }, required: ["name"] }, { name: "Z", count: 2 }, "task-1")],
  ["a choice gate over rows", () => translateChoiceGateToA2Ui(gate)],
  ["a choice gate with no row", () => translateChoiceGateToA2Ui({ ...gate, rows: [] })],
  ["a choice gate whose read failed, with a retry", () => translateChoiceGateToA2Ui({ ...gate, rows: [], read: "failed", retryAction: { name: "retry", label: "Try again" } })],
  ["a choice step", () => translateChoiceStepToA2Ui(SID, { declaration, rows })],
  ["a choice step whose rows cannot be read", () => translateChoiceStepToA2Ui(SID, { declaration, rows: "none" })],
  ["a form step with every field kind", () => translateFormStepToA2Ui(SID, form) ?? []],
];

describe("every message the translators emit is valid under the upstream package's checks", () => {
  const folder = installedUpstreamFolder(import.meta.url);

  for (const [name, emit] of outputs) {
    it(name, async (ctx) => {
      if (!folder) {
        if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
        ctx.skip("@a2ui/web_core is not installed here");
      }
      const messages = emit();
      expect(messages.length).toBeGreaterThan(0);
      expect(await upstreamMessageProblems(messages), "the translator's messages are valid under the upstream checks").toEqual([]);
    });
  }

  it("the failed read's checked messages hold the host's message component", () => {
    const [, update] = translateChoiceGateToA2Ui({ ...gate, rows: [], read: "failed" }) as [A2UiMessage, { updateComponents: { components: Record<string, unknown>[] } }];
    expect(update.updateComponents.components.find((c) => c.id === "error")).toEqual({ id: "error", component: "Text", text: "This list could not be read." });
  });

  it("the checks find an older binding, an unknown property and a Text variant the spec does not have", async (ctx) => {
    if (!folder) {
      if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
      ctx.skip("@a2ui/web_core is not installed here");
    }
    const [create, update] = translateChoiceGateToA2Ui(gate) as [A2UiMessage, { version: string; updateComponents: { surfaceId: string; components: Record<string, unknown>[] } }];
    const withComponent = (c: Record<string, unknown>) => [create, { ...update, updateComponents: { ...update.updateComponents, components: [...update.updateComponents.components, c] } }];
    expect(await upstreamMessageProblems(withComponent({ id: "x", component: "Text", text: { path: "/rows" } }))).toHaveLength(1);
    expect(await upstreamMessageProblems(withComponent({ id: "x", component: "Text", text: "Z", textFieldType: "shortText" }))).toHaveLength(1);
    expect(await upstreamMessageProblems(withComponent({ id: "x", component: "Text", text: "Z", variant: "h2" }))).toHaveLength(1);
    expect(await upstreamMessageProblems([{ ...create, version: "0.9" }])).not.toEqual([]);
  });
});
