/**
 * cinatra#6472 — only the outputs a flow hands to a filing step get digests under the model invocation.
 * The flow reader and digest are real. The answer store, database and server-only marker are doubles.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rememberModelStepAnswer } from "@cinatra-ai/a2a";
import { filedAnswerOutputs, rememberFiledAnswer } from "../run-action-decision-consumption";

vi.mock("server-only", () => ({}));
vi.mock("../db", () => ({ db: {} }));
vi.mock("@cinatra-ai/a2a", () => ({
  rememberModelStepAnswer: vi.fn(),
}));

const passthrough = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const propose = "agent_creation_request_propose";
const api = (id: string, tool: string, url = passthrough) => ({ id, component_type: "ApiNode", url, data: { tool } });
const ref = (key: string) => ({ $component_ref: key });
const edge = (from: string, output: string, to: string, input = output) => ({
  component_type: "DataFlowEdge",
  source_node: ref(from), source_output: output,
  destination_node: ref(to), destination_input: input,
});
const flow = (nodes: Record<string, unknown>, edges: unknown[] = [], held: Record<string, unknown> = {}) => ({
  component_type: "Flow", nodes: Object.keys(nodes).map(ref),
  $referenced_components: { ...nodes, ...held }, data_flow_connections: edges,
});
const model = { id: "write", component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/llm-bridge" };
const file = api("submit", propose);
const source = JSON.stringify(flow({
  model, other: { ...model, id: "rewrite" }, file, second: api("resubmit", propose),
  lookup: api("read", "objects_get"), elsewhere: api("remote", propose, "https://example.org/api/agents/passthrough"),
}, [
  edge("model", "draft", "file"), edge("model", "draft", "second"),
  edge("model", "title", "file"), edge("model", "summary", "file"),
  edge("model", "query", "lookup"), edge("model", "remote", "elsewhere"),
  edge("other", "unrelated", "file"),
]));
const step = { source, contextId: "context-1", executionAttemptId: "attempt-2", stepId: model.id };
const invocation = "invocation-3";

async function digest(draft: unknown) {
  await rememberFiledAnswer({ ...step, invocation, answer: { draft } });
  return vi.mocked(rememberModelStepAnswer).mock.lastCall![4].draft;
}

beforeEach(() => { vi.clearAllMocks(); });

describe("the record of a model answer handed to a filing step", () => {
  const draft = edge("model", "draft", "file");
  const direct = flow({ model, file }, [draft]);
  const inner = { ...direct, $referenced_components: { model } };
  const nested = (subflow: unknown) => ({ id: "nested", component_type: "FlowNode", subflow });
  const branches = flow({ model, other: { ...model, id: "rewrite" }, file }, [
    draft, edge("other", "revision", "file", "draft"),
  ]);

  // red-first-expect: is not a function
  it.each<[string, unknown, string, string[]]>([
    ["a direct edge", direct, "write", ["draft"]],
    ["a renamed output", flow({ model, file }, [edge("model", "draft", "file", "proposal")]), "write", ["draft"]],
    ["an inline subflow", flow({ child: nested(direct) }), "write", ["draft"]],
    ["a referenced subflow", flow({ child: nested(ref("inner")) }, [], { inner, file }), "write", ["draft"]],
    ["a loop", flow({ loop: { id: "each", component_type: "MapNode", subflow: direct } }), "write", ["draft"]],
    ["a parallel branch", flow({ parallel: {
      id: "fork", component_type: "ParallelFlowNode", subflows: [flow({}), direct],
    } }), "write", ["draft"]],
    ["a catch flow", flow({ handler: { id: "catch", component_type: "CatchExceptionNode", flow: direct } }), "write", ["draft"]],
    ["an edge written as a reference", flow({ model, file }, [ref("handover")], { handover: draft }), "write", ["draft"]],
    ["the first branch", branches, "write", ["draft"]],
    ["the second branch", branches, "rewrite", ["revision"]],
    ["the reference key instead of the step id", direct, "model", []],
    ["a component without an id is no run step", flow({ model: { ...model, id: undefined }, file }, [draft]), "model", []],
    ["through a nested flow's output", flow({ child: nested(flow({ model })), file },
      [edge("child", "draft", "file")]), "write", []],
    ["through a nested flow's input", flow({ model, child: nested(flow({ file })) },
      [edge("model", "draft", "child")]), "write", []],
    ["through another step", flow({ model, middle: api("read", "objects_get"), file },
      [edge("model", "draft", "middle"), edge("middle", "draft", "file")]), "write", []],
    ["a flow without written data edges", { ...direct, data_flow_connections: undefined }, "write", []],
    ["unresolved ends", flow({ model, file }, [edge("missing", "draft", "file"), edge("model", "draft", "missing")]), "write", []],
    ["missing names", flow({ model, file }, [{ ...draft, destination_input: null }, { ...draft, source_output: "" }]), "write", []],
    ["a malformed document", null, "write", []],
  ])("%s", (_shape, document, stepId, expected) => {
    expect(filedAnswerOutputs(JSON.stringify(document), stepId)).toEqual(expected);
  });

  // red-first-expect: is not a function
  it("names each output once and only for this step, tool and host URL", () => {
    expect(filedAnswerOutputs(source, model.id).sort()).toEqual(["draft", "summary", "title"]);
    expect(filedAnswerOutputs(source, "read")).toEqual([]);
    expect(filedAnswerOutputs("no flow", model.id)).toEqual([]);
  });

  // red-first-expect: is not a function
  it("records one SHA-256 digest per filed output present in the answer, leaving out the absent summary", async () => {
    const answer = { draft: { tools: [] }, title: "Draft", query: "private", extra: true };
    await rememberFiledAnswer({ ...step, invocation, answer });
    const sha256 = expect.stringMatching(/^[0-9a-f]{64}$/);
    expect(rememberModelStepAnswer).toHaveBeenCalledExactlyOnceWith(
      "context-1", "attempt-2", model.id, invocation, { draft: sha256, title: sha256 },
    );
  });

  // red-first-expect: is not a function
  it("matches an object to its JSON text despite reordered keys at both depths", async () => {
    const draft = { title: "Draft", settings: { limit: 1, enabled: true } };
    expect(await digest(draft)).toBe(await digest('{"settings":{"enabled":true,"limit":1},"title":"Draft"}'));
    expect(await digest(draft)).not.toBe(await digest({ ...draft, title: "Changed" }));
  });

  // red-first-expect: is not a function
  it("distinguishes plain texts and keeps numeric text distinct from a number", async () => {
    expect(await digest("first draft")).not.toBe(await digest("second draft"));
    expect(await digest("1")).not.toBe(await digest(1));
  });
});
