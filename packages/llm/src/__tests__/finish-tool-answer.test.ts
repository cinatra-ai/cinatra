// Core finishes the answer of a tool for the connector (cinatra#7758). Each call goes
// through the wrapper that every adapter of the registry gets.
// red-first-pin: for generate changes nothing for a connector that states no file forms
// red-first-pin: for stream changes nothing for a connector that states no file forms
// red-first-pin: generateWithFileInput takes no tools and gets the input of the caller
// red-first-pin: generateFromMediaFile takes no tools and gets the input of the caller
import { describe, expect, it } from "vitest";

import type {
  LlmFinishToolAnswer,
  LlmProviderAdapter,
  LlmTool,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { meterLlmProviderAdapter } from "../usage-metering";

const FORMS = { rules: [{ modelPrefixes: ["m-"], answerMimeTypes: ["image/png"], maxBytes: 10 }] };
const ROADS = ["generate", "stream"] as const;
type Road = (typeof ROADS)[number];
const NO_TOOLS = ["generateWithFileInput", "generateFromMediaFile"] as const;
type Input = Record<string, unknown> & { tools: LlmTool[]; finishToolAnswer?: LlmFinishToolAnswer };

/** What the adapter is called with. */
async function seenBy(road: Road | (typeof NO_TOOLS)[number], input: Input, toolAnswerInput: unknown): Promise<Input> {
  const seen: Input[] = [];
  const take = async (given: Input) => void seen.push(given);
  const adapter = { provider: "test", defaultModel: "m-1", [road]: take, toolAnswerInput };
  const metered = meterLlmProviderAdapter(adapter as unknown as LlmProviderAdapter);
  await (metered[road] as unknown as typeof take)(input);
  expect(seen).toHaveLength(1);
  return seen[0];
}

/** Runs the first tool as a connector does: `execute`, then the function of the call. */
async function answerOf(road: Road, tool: LlmTool) {
  const given = await seenBy(road, { tools: [tool] }, FORMS);
  const ran = given.tools[0] as Extract<LlmTool, { name: string }>;
  expect(given.finishToolAnswer).toBeTypeOf("function");
  return given.finishToolAnswer!(ran, await ran.execute({}));
}

const plain = (value: unknown): LlmTool => ({
  name: "plain",
  description: "",
  parameters: { type: "object" },
  execute: async () => value,
});

describe.each(ROADS)("the answer of a tool, finished by core for %s", (road) => {
  it("leaves each tool the same object, and reads no field of it before the call", async () => {
    class Tool {
      readonly #result = { done: true };
      get name() { return "of a class"; }
      get description() { return ""; }
      get parameters() { return { type: "object" as const }; }
      get lastResult(): unknown { throw new Error("nothing has run yet"); }
      async execute() { return this.#result; }
    }
    const ofClass = new Tool() as LlmTool;
    const frozen = Object.freeze(plain(1));
    const search: LlmTool = { type: "web_search" };
    const tools = [ofClass, frozen, search];
    const signal = new AbortController().signal;
    const input: Input = { tools, signal, model: "m-2", maxSteps: 3 };
    const given = await seenBy(road, input, FORMS);
    expect(given.tools).toBe(tools);
    expect(given.tools).toHaveLength(3);
    expect(given.tools[0]).toBe(ofClass);
    expect(given.tools[1]).toBe(frozen);
    expect(given.tools[2]).toBe(search);
    expect(given.signal).toBe(signal);
    // The call gains the function, on the stream road beside the usage report, and nothing else.
    const added = road === "stream" ? { onUsageData: expect.any(Function) } : {};
    expect(given).toEqual({ tools, signal, model: "m-2", maxSteps: 3, finishToolAnswer: expect.any(Function), ...added });
    // The input of the caller stays as it was: it may go to another adapter next.
    expect(Object.keys(input)).toEqual(["tools", "signal", "model", "maxSteps"]);
    expect(await answerOf(road, ofClass)).toEqual({ answer: [{ type: "text", text: '{"done":true}' }], message: [] });
  });

  it.each([
    ["an object", { a: 1 }, '{"a":1}'],
    ["a text", 'say "hi"', '"say \\"hi\\""'],
    ["nothing", undefined, "The tool's answer could not be read."],
    [
      "what is formed like a list of parts",
      [{ type: "image", mimeType: "image/png", name: "a.png", bytes: new Uint8Array([1, 2]) }],
      '[{"type":"image","mimeType":"image/png","name":"a.png","bytes":{"0":1,"1":2}}]',
    ],
  ])("gives %s as one text", async (_what, value, text) => {
    expect(await answerOf(road, plain(value))).toEqual({ answer: [{ type: "text", text }], message: [] });
  });

  it("gives a text of 40,000 characters whole, and cuts a longer one at the common limit", async () => {
    expect(await answerOf(road, plain("x".repeat(40_000)))).toEqual({
      answer: [{ type: "text", text: `"${"x".repeat(40_000)}"` }],
      message: [],
    });
    // The JSON of the text starts with a quotation mark, which counts.
    const text = `"${"x".repeat(59_999)}\nThe tool answer was cut. Showing 60000 of 70002 characters.`;
    expect(await answerOf(road, plain("x".repeat(70_000)))).toEqual({ answer: [{ type: "text", text }], message: [] });
  });

  it.each<[string, LlmTool]>([
    ["shell", { type: "shell", skills: [], execute: async () => [] }],
    ["sandbox", { type: "sandbox_execution", toolName: "sandbox_execute", description: "", execute: async () => [] }],
  ])("sends the text that a connector made for the %s as it is, up to the common limit", async (_which, tool) => {
    const { finishToolAnswer } = await seenBy(road, { tools: [tool] }, FORMS);
    expect(finishToolAnswer).toBeTypeOf("function");
    expect(finishToolAnswer!(tool, '# A "skill"\n')).toEqual({ answer: [{ type: "text", text: '# A "skill"\n' }], message: [] });
    const text = `${"x".repeat(60_000)}\nThe tool answer was cut. Showing 60000 of 70000 characters.`;
    expect(finishToolAnswer!(tool, "x".repeat(70_000))).toEqual({ answer: [{ type: "text", text }], message: [] });
    // A result that is no text yet becomes its JSON.
    const outputs = [{ stdout: "out", stderr: "", outcome: { type: "exit", exitCode: 0 } }];
    expect(finishToolAnswer!(tool, outputs)).toEqual({
      answer: [{ type: "text", text: '[{"stdout":"out","stderr":"","outcome":{"type":"exit","exitCode":0}}]' }],
      message: [],
    });
  });

  it("changes nothing for a connector that states no file forms", async () => {
    const tools = [plain("x".repeat(9_000))];
    const input: Input = { tools, model: "m-2", system: "Be brief" };
    const given = await seenBy(road, input, undefined);
    if (road === "generate") expect(given).toBe(input);
    // The stream road has always added its usage report, and adds nothing else.
    else expect(given).toEqual({ tools, model: "m-2", system: "Be brief", onUsageData: expect.any(Function) });
    expect("finishToolAnswer" in given).toBe(false);
    expect(given.tools).toBe(tools);
    expect(given.tools).toHaveLength(1);
    expect(Object.keys(input)).toEqual(["tools", "model", "system"]);
  });
});

it.each(NO_TOOLS)("%s takes no tools and gets the input of the caller", async (method) => {
  const input = { system: "Be brief", model: "m-2" } as unknown as Input;
  expect(await seenBy(method, input, FORMS)).toBe(input);
  expect(input).toEqual({ system: "Be brief", model: "m-2" });
});
