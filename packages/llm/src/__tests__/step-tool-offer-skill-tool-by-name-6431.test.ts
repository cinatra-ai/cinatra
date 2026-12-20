import { describe, it, expect, vi } from "vitest";
// cinatra#6431: a model step that declares its tool list keeps its skill only by naming the built-in tool that
// delivers it. The skill tools are built-in tools without a name of their own (the skill shell `{ type: "shell" }`,
// the container skills `{ type: "container_skills" }`); the run's offer filter keeps such a tool when the step's
// list carries its KIND, and only then. These cases pin that reading of the real filter; the run passes the step's
// list as `{ kind: "declared", tools }` (src/app/api/llm-bridge/route.ts, readRunPolicyBeforeProvider).
// red-first-pin: a list that names shell and a data tool is offered exactly the skill shell and that data tool
// red-first-pin: a list that names container_skills keeps the container skills
// red-first-pin: an empty list is offered nothing, the skill tools included
// red-first-pin: a step that declares nothing is offered what it is offered today
// red-first-pin: a name that is no offered tool is offered nothing, as today
// red-first-pin: a list that names only the model-facing name skill_file_read does not keep the skill shell
vi.mock("../registry", () => ({}));
vi.mock("../mcp-access", () => ({}));
vi.mock("../tools/skills", () => ({}));
import type * as StepToolOfferPolicy from "../step-tool-offer-policy";

let restrictStepToolOffers!: typeof StepToolOfferPolicy.restrictStepToolOffers;
async function load(): Promise<void> {
  ({ restrictStepToolOffers } = await import("../step-tool-offer-policy"));
}

const skillShell = { type: "shell", skills: [{ name: "example-skill", description: "d", path: "/skills/example-skill" }], execute: async () => [] };
const container = { type: "container_skills", skills: [{ skillId: "skill_example", version: "latest" }] };
const lookup = { type: "function", name: "example_lookup" };
const send = { type: "function", name: "example_send" };
const server = { type: "mcp", serverUrl: "https://example.test", serverLabel: "s", allowedTools: ["example_other"] };
const offered = [skillShell, container, lookup, send, server];

describe("a step's tool list can carry the skill tool by its kind (cinatra#6431)", () => {
  it("a list that names shell and a data tool is offered exactly the skill shell and that data tool", async () => {
    await load();
    expect(restrictStepToolOffers(offered as never, { kind: "declared", tools: ["shell", "example_lookup"] })).toEqual([skillShell, lookup]);
  });

  it("a list that names container_skills keeps the container skills", async () => {
    await load();
    expect(restrictStepToolOffers(offered as never, { kind: "declared", tools: ["shell", "container_skills"] })).toEqual([skillShell, container]);
  });

  it("an empty list is offered nothing, the skill tools included", async () => {
    await load();
    expect(restrictStepToolOffers(offered as never, { kind: "declared", tools: [] })).toBeUndefined();
  });

  it("a step that declares nothing is offered what it is offered today", async () => {
    await load();
    expect(restrictStepToolOffers(offered as never, { kind: "undeclared" })).toEqual(offered);
  });

  it("a name that is no offered tool is offered nothing, as today", async () => {
    await load();
    expect(restrictStepToolOffers(offered as never, { kind: "declared", tools: ["example_missing"] })).toBeUndefined();
    expect(restrictStepToolOffers(offered as never, { kind: "declared", tools: ["example_missing", "shell"] })).toEqual([skillShell]);
  });

  it("a list that names only the model-facing name skill_file_read does not keep the skill shell", async () => {
    await load();
    expect(restrictStepToolOffers([skillShell, lookup] as never, { kind: "declared", tools: ["skill_file_read", "example_lookup"] })).toEqual([lookup]);
  });
});
