// red-first-expect: is not a function
/**
 * cinatra#6472 — only the outputs a flow hands to a filing step get digests under the model invocation.
 * The flow reader and digest are real. The answer store, database and server-only marker are doubles.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openModelStepAnswer, rememberModelStepAnswer } from "@cinatra-ai/a2a";
import { filedAnswerOutputs, openFiledAnswer, rememberFiledAnswer } from "../run-action-decision-consumption";

vi.mock("server-only", () => ({}));
vi.mock("../db", () => ({ db: {} }));
vi.mock("@cinatra-ai/a2a", () => ({
  openModelStepAnswer: vi.fn(),
  rememberModelStepAnswer: vi.fn(),
}));

const passthrough = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const propose = "agent_creation_request_propose";
const api = (tool: string, url = passthrough) => ({ component_type: "ApiNode", url, data: { tool } });
const edge = (from: string, output: string, to: string) => ({
  source_node: { $component_ref: from }, source_output: output,
  destination_node: { $component_ref: to }, destination_input: output,
});
const model = { component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/llm-bridge" };
const source = JSON.stringify({
  component_type: "Flow",
  $referenced_components: {
    model, other: model, file: api(propose), second: api(propose),
    lookup: api("objects_get"), elsewhere: api(propose, "https://example.org/api/agents/passthrough"),
  },
  data_flow_connections: [
    edge("model", "draft", "file"), edge("model", "draft", "second"),
    edge("model", "title", "file"), edge("model", "summary", "file"),
    edge("model", "query", "lookup"), edge("model", "remote", "elsewhere"),
    edge("other", "unrelated", "file"),
  ],
});
const step = { source, runId: "run-1", executionAttemptId: "attempt-2", stepId: "model" };
const invocation = "invocation-3";

async function digest(draft: unknown) {
  await rememberFiledAnswer({ ...step, invocation, answer: { draft } });
  return vi.mocked(rememberModelStepAnswer).mock.lastCall![4].draft;
}

beforeEach(() => { vi.clearAllMocks(); });

describe("the record of a model answer handed to a filing step", () => {
  it("names each output once and only for this step, tool and host URL", () => {
    expect(filedAnswerOutputs(source, "model").sort()).toEqual(["draft", "summary", "title"]);
    expect(filedAnswerOutputs("no flow", "model")).toEqual([]);
  });

  it("opens nothing for a step whose outputs nobody files", async () => {
    expect(await openFiledAnswer({ ...step, stepId: "lookup" })).toBeNull();
    expect(openModelStepAnswer).not.toHaveBeenCalled();
  });

  it("returns the invocation opened for this run, attempt and step", async () => {
    vi.mocked(openModelStepAnswer).mockResolvedValueOnce(invocation);
    expect(await openFiledAnswer(step)).toBe(invocation);
    expect(openModelStepAnswer).toHaveBeenCalledExactlyOnceWith("run-1", "attempt-2", "model");
  });

  it("passes on a failure to open the record", async () => {
    const failure = new Error("store unavailable");
    vi.mocked(openModelStepAnswer).mockRejectedValueOnce(failure);
    await expect(openFiledAnswer(step)).rejects.toBe(failure);
  });

  it("records one SHA-256 digest per filed output present in the answer, leaving out the absent summary", async () => {
    const answer = { draft: { tools: [] }, title: "Draft", query: "private", extra: true };
    await rememberFiledAnswer({ ...step, invocation, answer });
    const sha256 = expect.stringMatching(/^[0-9a-f]{64}$/);
    expect(rememberModelStepAnswer).toHaveBeenCalledExactlyOnceWith(
      "run-1", "attempt-2", "model", invocation, { draft: sha256, title: sha256 },
    );
  });

  it("matches an object to its JSON text despite reordered keys at both depths", async () => {
    const draft = { title: "Draft", settings: { limit: 1, enabled: true } };
    expect(await digest(draft)).toBe(await digest('{"settings":{"enabled":true,"limit":1},"title":"Draft"}'));
    expect(await digest(draft)).not.toBe(await digest({ ...draft, title: "Changed" }));
  });

  it("distinguishes plain texts and keeps numeric text distinct from a number", async () => {
    expect(await digest("first draft")).not.toBe(await digest("second draft"));
    expect(await digest("1")).not.toBe(await digest(1));
  });
});
