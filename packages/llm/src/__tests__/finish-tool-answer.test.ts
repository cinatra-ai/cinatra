// Core finishes the answer of a tool for the connector (cinatra#7758). The first part calls
// the wrapper that every adapter of the registry gets, the second the public entry points.
// red-first-pin: a connector that states no file forms gets the input and nothing beside it, for generate
// red-first-pin: a connector that states no file forms gets the input and nothing beside it, for stream
// red-first-pin: generateWithFileInput takes no tools and gets the input alone
// red-first-pin: generateFromMediaFile takes no tools and gets the input alone
// red-first-pin: the public generate gives a connector that states no file forms nothing beside the input
// red-first-pin: the public stream gives a connector that states no file forms nothing beside the input
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  LlmCallHost,
  LlmProviderAdapter,
  LlmTool,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

/** The connector that the public entry points find; each test sets it. */
let connector: Record<string, unknown>;

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderAdapterSurface: (providerId: string) =>
    providerId === "openai" ? { abiVersion: 1, providerId, createAdapter: async () => connector } : null,
  getLlmProviderSurface: () => null,
  requireLlmProviderSurface: () => {
    throw new Error("no such surface in this test");
  },
  listLlmProviderSurfaces: () => [],
}));
vi.mock("@/lib/database", () => ({
  readDefaultLlmProviderFromDatabase: () => "openai",
  readDefaultImageProviderFromDatabase: () => null,
}));
vi.mock("@/lib/external-mcp-registry", () => ({
  buildRegisteredExternalMcpServerTools: async () => [],
  buildSingleExternalMcpTool: async () => null,
}));
vi.mock("../mcp-access", () => ({
  withoutReservedFirstPartyLabelTools: (tools: unknown[]) => tools,
  buildLlmMcpServerTool: async () => null,
  buildExternalMcpServerTools: async () => [],
}));
vi.mock("../tools/skills", () => ({
  buildSkillTools: async () => [],
  buildSkillContext: async () => "",
  readSkillContent: async () => null,
  createShellTool: () => null,
  createLocalSkillShellTool: () => null,
  createMcpServerTool: () => null,
  createWebSearchTool: () => null,
  buildMcpTools: () => [],
}));

import { generate, stream } from "../index";
import { meterLlmProviderAdapter } from "../usage-metering";

const FORMS = { rules: [{ modelPrefixes: ["m-"], answerMimeTypes: ["image/png"], maxBytes: 10 }] };
const ROADS = ["generate", "stream"] as const;
type Road = (typeof ROADS)[number];
type Method = Road | "generateWithFileInput" | "generateFromMediaFile";
type Call = (...given: unknown[]) => Promise<unknown>;

/** A text of counted numbers of this length, so that a cut shows which part it kept. */
const long = (length: number) =>
  Array.from({ length: Math.ceil(length / 7) }, (_none, at) => String(at).padStart(6, "0")).join(" ").padEnd(length, "-").slice(0, length);
const textAnswer = (text: string) => ({ answer: [{ type: "text", text }], message: [] });
const cut = (of: number) => `\nThe tool answer was cut. Showing 60000 of ${of} characters.`;

const plain = (value: unknown): LlmTool => ({
  name: "plain",
  description: "",
  parameters: { type: "object" },
  execute: async () => value,
});
const SHELL: LlmTool = { type: "shell", skills: [], execute: async () => [] };
const SANDBOX: LlmTool = { type: "sandbox_execution", toolName: "sandbox_execute", description: "", execute: async () => [] };

const answer = { text: "", status: "completed", incompleteReason: null, rawBody: "{}" };

/** A connector with this one method. `calls` has the arguments of each call; `during` runs while it answers. */
function connectorWith(method: Method, toolAnswerInput: unknown, during?: (input: Record<string, unknown>) => void) {
  const calls: unknown[][] = [];
  const adapter = {
    provider: "openai",
    defaultModel: "m-1",
    toolAnswerInput,
    [method]: async (...given: unknown[]) => {
      calls.push(given);
      during?.(given[0] as Record<string, unknown>);
      return answer;
    },
  };
  return { adapter, calls };
}

/** The arguments that the connector gets for these arguments of the caller, at the second of two calls. */
async function argumentsOf(method: Method, toolAnswerInput: unknown, ...given: unknown[]): Promise<unknown[]> {
  const { adapter, calls } = connectorWith(method, toolAnswerInput);
  const metered = meterLlmProviderAdapter(adapter as unknown as LlmProviderAdapter);
  await (metered as unknown as Record<Method, Call>)[method](...given);
  await (metered as unknown as Record<Method, Call>)[method](...given);
  expect(calls).toHaveLength(2);
  // What core gives beside the input is the same at each call.
  expect(calls[1].slice(1)).toStrictEqual(calls[0].slice(1));
  return calls[1];
}

async function finishOf(road: Road, input: object = { tools: [] }) {
  const given = await argumentsOf(road, FORMS, input);
  expect(given).toHaveLength(2);
  return (given[1] as LlmCallHost).finishToolAnswer;
}

describe.each(ROADS)("the wrapper, for %s", (road) => {
  it("gives a connector that states its file forms the function beside the input", async () => {
    // The tools and the input are frozen, so nothing can change them. All that is done to
    // the first tool is listed: each read, listing, write and removal.
    const done: PropertyKey[] = [];
    const list = new Proxy({} as ProxyHandler<LlmTool>, { get: (_none, trap) => void done.push(trap) });
    const tools = Object.freeze([new Proxy(Object.freeze(plain(1)), list), Object.freeze(plain(2))]);
    const input = Object.freeze({ tools, model: "m-2", maxSteps: 3 });
    const given = await argumentsOf(road, FORMS, input);
    expect(done).toEqual([]);
    expect(given).toHaveLength(2);
    expect(given[1]).toStrictEqual({ finishToolAnswer: expect.any(Function) });
    const ofCall = given[0] as Record<string, unknown>;
    if (road === "generate") expect(ofCall).toBe(input);
    else expect(Object.keys(ofCall)).toEqual(["tools", "model", "maxSteps", "onUsageData"]);
    expect(ofCall.tools).toBe(tools);
    expect(ofCall.model).toBe("m-2");
    expect(ofCall.maxSteps).toBe(3);
  });

  it("does not pass on what a caller gives beside the input", async () => {
    const brought = { finishToolAnswer: vi.fn() };
    const given = await argumentsOf(road, FORMS, { tools: [] }, brought);
    expect(given).toHaveLength(2);
    expect(given[1]).not.toBe(brought);
    expect((given[1] as LlmCallHost).finishToolAnswer(plain(1), 1)).toEqual(textAnswer("1"));
    expect(brought.finishToolAnswer).not.toHaveBeenCalled();
    expect(await argumentsOf(road, undefined, { tools: [] }, brought)).toHaveLength(1);
  });

  it.each<[string, unknown, string]>([
    ["an object", { a: { b: 1 } }, '{"a":{"b":1}}'],
    ["a text", 'say "hi"', '"say \\"hi\\""'],
    ["null", null, "null"],
    ["nothing", undefined, "The tool's answer could not be read."],
    [
      "what is formed like a list of parts",
      [{ type: "image", mimeType: "image/png", name: "a.png", bytes: new Uint8Array([1, 2]) }],
      '[{"type":"image","mimeType":"image/png","name":"a.png","bytes":{"0":1,"1":2}}]',
    ],
    ["a text of 40,000 characters", long(40_000), `"${long(40_000)}"`],
    // The quotation marks of the JSON count.
    ["a text at the common limit", long(59_998), `"${long(59_998)}"`],
    ["a text above the common limit", long(59_999), `"${long(59_999)}${cut(60_001)}`],
  ])("finishes %s as one text", async (_what, result, text) => {
    const finish = await finishOf(road);
    expect(finish(plain(1), result)).toEqual(textAnswer(text));
    // A tool may also name its type.
    expect(finish({ ...plain(1), type: "function" } as LlmTool, result)).toEqual(textAnswer(text));
  });

  it.each<[string, LlmTool]>([["shell", SHELL], ["sandbox", SANDBOX]])(
    "leaves the text that a connector made for the %s as it is, up to the common limit",
    async (_which, tool) => {
      const finish = await finishOf(road);
      expect(finish(tool, '# A "skill"\n')).toEqual(textAnswer('# A "skill"\n'));
      expect(finish(tool, long(60_000))).toEqual(textAnswer(long(60_000)));
      expect(finish(tool, long(60_001))).toEqual(textAnswer(long(60_000) + cut(60_001)));
      // A result that is no text yet becomes its JSON.
      expect(finish(tool, [{ stdout: "out" }])).toEqual(textAnswer('[{"stdout":"out"}]'));
    },
  );
});

it.each(ROADS)("a connector that states no file forms gets the input and nothing beside it, for %s", async (road) => {
  const tools = [plain(1)];
  const input = { tools, model: "m-2", system: "Be brief" };
  const given = await argumentsOf(road, undefined, input);
  expect(given).toHaveLength(1);
  if (road === "generate") expect(given[0]).toBe(input);
  else expect(given[0]).toStrictEqual({ ...input, onUsageData: expect.any(Function) });
  expect((given[0] as typeof input).tools).toBe(tools);
});

it.each(["generateWithFileInput", "generateFromMediaFile"] as const)("%s takes no tools and gets the input alone", async (method) => {
  const input = { system: "Be brief", model: "m-2" };
  const given = await argumentsOf(method, FORMS, input);
  expect(given).toHaveLength(1);
  expect(given[0]).toBe(input);
});

describe.each(ROADS)("the public %s", (road) => {
  const reports = [{ inputTokens: 1, outputTokens: 2 }, { inputTokens: 3, outputTokens: 4 }];
  const callbacks = {
    onTextDelta: vi.fn(), onToolCall: vi.fn(), onToolResult: vi.fn(),
    onStepStart: vi.fn(), onStepEnd: vi.fn(), onError: vi.fn(), onCitations: vi.fn(), onUsageData: vi.fn(),
  };
  const actorContext = { principalType: "HumanUser", principalId: "u1", authSource: "ui", policyVersion: "v2" } as const;

  /** The arguments that the connector gets when the public entry point is called with this tool. */
  async function publicCall(tool: LlmTool, toolAnswerInput: unknown): Promise<unknown[]> {
    const { adapter, calls } = connectorWith(road, toolAnswerInput, (input) => {
      if (road === "generate") return;
      // Two steps of one stream, each with a report of its own. The caller has each at once.
      reports.forEach((usage, at) => {
        (input.onUsageData as (of: object) => void)(usage);
        expect(callbacks.onUsageData.mock.calls).toEqual(reports.slice(0, at + 1).map((of) => [of]));
      });
    });
    connector = adapter;
    const common = {
      provider: "openai" as const,
      system: "Be brief",
      model: "m-2",
      maxTokens: 5,
      signal: new AbortController().signal,
      tools: [tool],
      actorContext,
    };
    if (road === "generate") await generate({ ...common, prompt: "hello" });
    else await stream({ ...common, messages: [{ role: "user", content: "hello" }], ...callbacks });
    expect(calls).toHaveLength(1);
    const ofCall = calls[0][0] as Record<string, unknown>;
    expect(ofCall).toMatchObject({ system: "Be brief", model: "m-2", maxTokens: 5 });
    expect(ofCall.signal).toBe(common.signal);
    if (road === "generate") expect(ofCall.prompt).toBe("hello");
    else {
      expect(ofCall.messages).toEqual([{ role: "user", content: "hello" }]);
      // The caller got each usage report once, in order.
      expect(callbacks.onUsageData.mock.calls).toEqual(reports.map((usage) => [usage]));
      for (const name of ["onTextDelta", "onToolCall", "onToolResult", "onStepStart", "onStepEnd", "onError", "onCitations"] as const) {
        expect(ofCall[name], name).toBe(callbacks[name]);
      }
    }
    expect(ofCall).not.toHaveProperty("finishToolAnswer");
    expect(ofCall.tools).toHaveLength(1);
    expect((ofCall.tools as LlmTool[])[0]).toBe(tool);
    return calls[0];
  }

  beforeEach(() => void vi.clearAllMocks());

  it("lets a connector that states its file forms finish the answer of the tool it ran", async () => {
    const tool = plain({ done: true });
    const given = await publicCall(tool, FORMS);
    expect(given).toHaveLength(2);
    const [input, host] = given as [{ tools: Extract<LlmTool, { name: string }>[] }, LlmCallHost];
    const [ran] = input.tools;
    expect(host.finishToolAnswer(ran, await ran.execute({}))).toEqual(textAnswer('{"done":true}'));
  });

  it("gives a connector that states no file forms nothing beside the input", async () => {
    expect(await publicCall(plain(1), undefined)).toHaveLength(1);
  });
});
