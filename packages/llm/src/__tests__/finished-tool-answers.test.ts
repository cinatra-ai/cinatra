// Core finishes the answer of a tool for the model that asked (cinatra#7758). The
// calls go through the wrapper that every adapter of the registry gets.
import { describe, expect, it } from "vitest";

import type {
  LlmProviderAdapter,
  LlmTool,
  LlmToolAnswerPart,
  PreparedLlmToolAnswer,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { toolThatAnswersWithParts } from "../finished-tool-answers";
import { meterLlmProviderAdapter } from "../usage-metering";

const FORMS = {
  rules: [
    { modelPrefixes: ["sees-"], answerMimeTypes: ["image/png", "application/pdf"], messageMimeTypes: ["audio/mpeg"], maxBytes: 10 },
    { modelPrefixes: ["reads-"], answerMimeTypes: ["application/pdf"], maxBytes: 10 },
  ],
};
const PARAMETERS = { type: "object" as const };
const text: LlmToolAnswerPart = { type: "text", text: "Read this" };
const picture: LlmToolAnswerPart = { type: "image", mimeType: "image/png", name: "a.png", bytes: new Uint8Array([1, 2, 3]) };
const file: LlmToolAnswerPart = { type: "file", mimeType: "application/pdf", name: "b.pdf", bytes: new Uint8Array([4, 5]) };
const sound: LlmToolAnswerPart = { type: "file", mimeType: "audio/mpeg", name: "c.mp3", bytes: new Uint8Array([6]) };

const plain = (value: unknown): LlmTool => ({ name: "plain", description: "", parameters: PARAMETERS, execute: async () => value });
const reader = (...parts: LlmToolAnswerPart[]): LlmTool =>
  toolThatAnswersWithParts({ name: "reader", description: "", parameters: PARAMETERS, execute: async () => parts });

/** What the adapter is called with, on each of its two roads. */
async function handedOver(tool: LlmTool, over: { toolAnswerInput?: unknown; model?: string } = {}, road: "generate" | "stream" = "generate") {
  const seen: { tools: LlmTool[] }[] = [];
  const take = async (input: { tools: LlmTool[] }) => void seen.push(input);
  const adapter = { provider: "test", defaultModel: "sees-1", generate: take, stream: take, ...("toolAnswerInput" in over ? { toolAnswerInput: over.toolAnswerInput } : { toolAnswerInput: FORMS }) };
  const input = { tools: [tool], ...(over.model ? { model: over.model } : {}) };
  await (meterLlmProviderAdapter(adapter as unknown as LlmProviderAdapter)[road] as unknown as typeof take)(input);
  return { tool: seen[0].tools[0] as Extract<LlmTool, { name: string }>, input, seen: seen[0] };
}
/** Runs a tool as an adapter does. */
async function answerOf(...args: Parameters<typeof handedOver>): Promise<PreparedLlmToolAnswer> {
  const { tool } = await handedOver(...args);
  return tool.finishAnswer!(await tool.execute({}));
}

describe("a tool of core that answers with parts", () => {
  // red-first-expect: finished-tool-answers
  it.each(["generate", "stream"] as const)("hands a text, a picture and a file to %s, the same parts and bytes", async (road) => {
    const { answer, message } = await answerOf(reader(text, picture, file), {}, road);
    expect(answer).toHaveLength(3);
    [text, picture, file].forEach((part, index) => expect(answer[index]).toBe(part));
    expect(message).toEqual([]);
  });

  it("asks the statement for the model of the call, and for the default model without one", async () => {
    const note = { type: "text", text: "This model cannot open a.png (image/png)." };
    expect((await answerOf(reader(picture))).answer).toEqual([picture]);
    expect((await answerOf(reader(picture), { model: "reads-1" })).answer).toEqual([note]);
  });

  it("puts a file that is taken in a message only into the message", async () => {
    const { answer, message } = await answerOf(reader(sound));
    expect(message).toEqual([sound]);
    expect(answer).toEqual([{ type: "text", text: "c.mp3 follows in the next message." }]);
  });

  it("keeps what it says about itself when the tool is copied", async () => {
    expect((await answerOf({ ...reader(picture) })).answer).toEqual([picture]);
  });

  it("gives an adapter that states no forms one text and never the bytes", async () => {
    const { tool } = await handedOver(reader(text, picture), { toolAnswerInput: undefined });
    expect(tool.finishAnswer).toBeUndefined();
    expect(await tool.execute({})).toBe("Read this\nThis model cannot open a.png (image/png).");
  });

  it("gives an adapter that states no rule the text and a note, and nothing for the message", async () => {
    const note = { type: "text", text: "This model cannot open a.png (image/png)." };
    expect(await answerOf(reader(text, picture), { toolAnswerInput: { rules: [] } })).toEqual({ answer: [text, note], message: [] });
  });
});

describe("a tool with a plain answer", () => {
  it.each([
    ["an object", { a: 1 }],
    ["a text", "hello"],
    ["what looks like a list of parts", [{ type: "image", mimeType: "image/png", name: "a.png", bytes: "AQID" }]],
    ["parts under the name of a mark", { "answers-with-parts": true, parts: [text] }],
  ])("gives %s as its JSON", async (_what, value) => {
    expect(await answerOf(plain(value))).toEqual({ answer: [{ type: "text", text: JSON.stringify(value) }], message: [] });
  });

  it("gives a text of 40,000 characters whole, and cuts at the common limit", async () => {
    const long = "x".repeat(40_000);
    expect((await answerOf(plain(long))).answer).toEqual([{ type: "text", text: JSON.stringify(long) }]);
    // The text is JSON, so it starts with a quotation mark.
    const cut = `"${"x".repeat(59_999)}\nThe tool answer was cut. Showing 60000 of 70002 characters.`;
    expect(await answerOf(plain("x".repeat(70_000)))).toEqual({ answer: [{ type: "text", text: cut }], message: [] });
  });

  it.each(["generate", "stream"] as const)("reaches %s of an adapter that states no forms as it is, so its own limit holds", async (road) => {
    const tool = plain("x".repeat(9_000));
    const { tool: given, input, seen } = await handedOver(tool, { toolAnswerInput: undefined }, road);
    expect(given).toBe(tool);
    if (road === "generate") expect(seen).toBe(input);
    expect(given.finishAnswer).toBeUndefined();
    expect(await given.execute({})).toBe("x".repeat(9_000));
  });
});

describe("the shell and the sandbox", () => {
  const outputs = [{ stdout: "out", stderr: "", outcome: { type: "exit" as const, exitCode: 0 } }];
  const shell: LlmTool = { type: "shell", skills: [], execute: async () => outputs };
  const sandbox: LlmTool = { type: "sandbox_execution", toolName: "sandbox_execute", description: "", execute: async () => outputs };

  it.each([["shell", shell], ["sandbox", sandbox]])("the %s keeps its result, and its text gets the common limit", async (_which, tool) => {
    const given = (await handedOver(tool)).tool as unknown as { execute: (a: object) => Promise<unknown>; finishAnswer: (v: unknown) => PreparedLlmToolAnswer };
    expect(await given.execute({ commands: [] })).toBe(outputs);
    // The content of a skill file is a text already: it is not put into JSON again.
    expect(given.finishAnswer("# A \"skill\"\n")).toEqual({ answer: [{ type: "text", text: "# A \"skill\"\n" }], message: [] });
    const cut = `${"x".repeat(60_000)}\nThe tool answer was cut. Showing 60000 of 70000 characters.`;
    expect(given.finishAnswer("x".repeat(70_000))).toEqual({ answer: [{ type: "text", text: cut }], message: [] });
    expect((await handedOver(tool, { toolAnswerInput: undefined })).tool).toBe(tool);
  });

  it("gives a tool that the provider runs nothing to finish", async () => {
    const search = { type: "web_search" } as unknown as LlmTool;
    expect((await handedOver(search)).tool).toBe(search);
  });
});

describe("a tool that is an object of a class", () => {
  /** Its `execute` is a method of the class, and it needs the tool itself as `this`. */
  class Tool {
    name = "made"; toolName = "sandbox_execute"; description = ""; parameters = PARAMETERS; skills = [];
    readonly #result: unknown;
    constructor(readonly type: "function" | "shell" | "sandbox_execution", result: unknown) { this.#result = result; }
    async execute(args: unknown) { return { args, result: this.#result }; }
  }
  const args = { commands: ["ls"] };

  it.each(["function", "shell", "sandbox_execution"] as const)("runs a %s tool with its own method", async (type) => {
    const { tool } = await handedOver(new Tool(type, "done") as unknown as LlmTool);
    expect(await tool.execute(args)).toEqual({ args, result: "done" });
    expect(tool.finishAnswer).toBeTypeOf("function");
  });

  it.each([["states its forms", FORMS], ["states no forms", undefined]])("runs a tool that answers with parts for an adapter that %s", async (_which, toolAnswerInput) => {
    class Parts extends Tool {
      override async execute(given: unknown) { return [text, (await super.execute(given)).result] as never; }
    }
    const made = toolThatAnswersWithParts(new Parts("function", picture) as unknown as Parameters<typeof toolThatAnswersWithParts>[0]);
    const { tool } = await handedOver(made, { toolAnswerInput });
    const result = await tool.execute(args);
    if (toolAnswerInput) expect(tool.finishAnswer!(result)).toEqual({ answer: [text, picture], message: [] });
    else expect(result).toBe("Read this\nThis model cannot open a.png (image/png).");
  });
});
