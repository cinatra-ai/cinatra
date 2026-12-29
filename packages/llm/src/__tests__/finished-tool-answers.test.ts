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
// Each use makes its own part, so what is expected does not change with what was handed over.
const text = (): LlmToolAnswerPart => ({ type: "text", text: "Read this" });
const picture = (): LlmToolAnswerPart => ({ type: "image", mimeType: "image/png", name: "a.png", bytes: new Uint8Array([1, 2, 3]) });
const file = (): LlmToolAnswerPart => ({ type: "file", mimeType: "application/pdf", name: "b.pdf", bytes: new Uint8Array([4, 5]) });
const sound = (): LlmToolAnswerPart => ({ type: "file", mimeType: "audio/mpeg", name: "c.mp3", bytes: new Uint8Array([6]) });

const plain = (value: unknown): LlmTool => ({ name: "plain", description: "", parameters: PARAMETERS, execute: async () => value });
const reader = (...parts: LlmToolAnswerPart[]): LlmTool =>
  toolThatAnswersWithParts({ name: "reader", description: "", parameters: PARAMETERS, execute: async () => parts });

/** What the adapter is called with, on each of its two roads. */
async function seenBy<I extends { tools: LlmTool[] }>(input: I, toolAnswerInput: unknown, road: "generate" | "stream"): Promise<I> {
  const seen: I[] = [];
  const take = async (given: I) => void seen.push(given);
  const adapter = { provider: "test", defaultModel: "sees-1", generate: take, stream: take, toolAnswerInput };
  await (meterLlmProviderAdapter(adapter as unknown as LlmProviderAdapter)[road] as unknown as typeof take)(input);
  return seen[0];
}
/** The same for one tool. */
async function handedOver(tool: LlmTool, over: { toolAnswerInput?: unknown; model?: string } = {}, road: "generate" | "stream" = "generate") {
  const input = { tools: [tool], ...(over.model ? { model: over.model } : {}) };
  const seen = await seenBy(input, "toolAnswerInput" in over ? over.toolAnswerInput : FORMS, road);
  return { tool: seen.tools[0] as Extract<LlmTool, { name: string }>, input, seen };
}
/** Runs a tool as an adapter does. */
async function answerOf(...args: Parameters<typeof handedOver>): Promise<PreparedLlmToolAnswer> {
  const { tool } = await handedOver(...args);
  return tool.finishAnswer!(await tool.execute({}));
}

describe("a call with several tools", () => {
  const search = { type: "web_search" } as unknown as LlmTool;

  it.each(["generate", "stream"] as const)("finishes each tool in its own way for %s, and changes nothing else", async (road) => {
    const signal = new AbortController().signal;
    const rest = { system: "Be brief", messages: [{ role: "user", content: "hi" }], signal, maxSteps: 3, model: "sees-2" };
    const mine = [plain("hello"), reader(picture()), search];
    const before = mine.map((tool) => ({ ...tool }));
    const { tools, onUsageData: _onUsageData, ...others } = await seenBy({ ...rest, tools: mine } as typeof rest & { tools: LlmTool[]; onUsageData?: unknown }, FORMS, road);
    expect(others).toEqual(rest);
    expect(others.signal).toBe(signal);
    expect(tools).toHaveLength(3);
    const finished = tools.slice(0, 2) as Extract<LlmTool, { name: string }>[];
    expect(finished.map((tool) => tool.name)).toEqual(["plain", "reader"]);
    expect(finished[0].finishAnswer!(await finished[0].execute({}))).toEqual({ answer: [{ type: "text", text: '"hello"' }], message: [] });
    expect(finished[1].finishAnswer!(await finished[1].execute({}))).toEqual({ answer: [picture()], message: [] });
    expect(tools[2]).toBe(search);
    // The tools of the caller stay as they were: they may go to another adapter next.
    expect(mine.map((tool) => ({ ...tool }))).toStrictEqual(before);
  });
});

describe("a tool of core that answers with parts", () => {
  // red-first-expect: finished-tool-answers
  it.each(["generate", "stream"] as const)("hands a text, a picture and a file to %s, the same parts and bytes", async (road) => {
    expect(await answerOf(reader(text(), picture(), file()), {}, road)).toEqual({
      answer: [
        { type: "text", text: "Read this" },
        { type: "image", mimeType: "image/png", name: "a.png", bytes: new Uint8Array([1, 2, 3]) },
        { type: "file", mimeType: "application/pdf", name: "b.pdf", bytes: new Uint8Array([4, 5]) },
      ],
      message: [],
    });
  });

  it("asks the statement for the model of the call, and for the default model without one", async () => {
    const note = { type: "text", text: "This model cannot open a.png (image/png)." };
    expect(await answerOf(reader(picture()))).toEqual({ answer: [picture()], message: [] });
    expect(await answerOf(reader(picture()), { model: "reads-1" })).toEqual({ answer: [note], message: [] });
  });

  it("puts a file that is taken in a message only into the message", async () => {
    const { answer, message } = await answerOf(reader(sound()));
    expect(message).toEqual([sound()]);
    expect(answer).toEqual([{ type: "text", text: "c.mp3 follows in the next message." }]);
  });

  it("keeps what it says about itself when the tool is copied", async () => {
    expect((await answerOf({ ...reader(picture()) })).answer).toEqual([picture()]);
  });

  it.each([["states its forms", FORMS], ["states no forms", undefined]])("keeps it, and its name, when another tool is made from it, for an adapter that %s", async (_which, toolAnswerInput) => {
    const { tool } = await handedOver(Object.create(reader(picture())), { toolAnswerInput });
    expect({ ...tool }).toMatchObject({ name: "reader", description: "", parameters: PARAMETERS });
    const result = await tool.execute({});
    if (toolAnswerInput) expect(tool.finishAnswer!(result).answer).toEqual([picture()]);
    else expect(result).toBe("This model cannot open a.png (image/png).");
  });

  it("gives an adapter that states no forms one text and never the bytes", async () => {
    const { tool } = await handedOver(reader(text(), picture()), { toolAnswerInput: undefined });
    expect(tool.finishAnswer).toBeUndefined();
    expect(await tool.execute({})).toBe("Read this\nThis model cannot open a.png (image/png).");
  });

  it("gives an adapter that states no rule the text and a note, and nothing for the message", async () => {
    const note = { type: "text", text: "This model cannot open a.png (image/png)." };
    expect(await answerOf(reader(text(), picture()), { toolAnswerInput: { rules: [] } })).toEqual({ answer: [text(), note], message: [] });
  });
});

describe("a tool with a plain answer", () => {
  it.each([
    ["an object", { a: 1 }],
    ["a text", "hello"],
    ["what looks like a list of parts", [{ type: "image", mimeType: "image/png", name: "a.png", bytes: "AQID" }]],
    ["parts under the name of a mark", { "answers-with-parts": true, parts: [text()] }],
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
  const made = () => [{ stdout: "out", stderr: "", outcome: { type: "exit" as const, exitCode: 0 } }];
  const outputs = made();
  const shell: LlmTool = { type: "shell", skills: [], execute: async () => outputs };
  const sandbox: LlmTool = { type: "sandbox_execution", toolName: "sandbox_execute", description: "", execute: async () => outputs };

  it.each([["shell", shell], ["sandbox", sandbox]])("the %s keeps its result, and its text gets the common limit", async (_which, tool) => {
    const given = (await handedOver(tool)).tool as unknown as { execute: (a: object) => Promise<unknown>; finishAnswer: (v: unknown) => PreparedLlmToolAnswer };
    expect("finishAnswer" in tool).toBe(false);
    expect(await given.execute({ commands: [] })).toBe(outputs);
    expect(outputs).toEqual(made());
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
  type Kind = "function" | "shell" | "sandbox_execution";
  /** What it says about itself comes from getters of the class, and `execute` is a
   *  method of it. Each of them needs the tool itself as `this`. */
  class Tool {
    readonly #type: Kind;
    readonly #result: unknown;
    constructor(type: Kind, result: unknown) { this.#type = type; this.#result = result; }
    get type() { return this.#type; }
    get name() { return `${this.#type} name`; }
    get toolName() { return `${this.#type} tool`; }
    get description() { return `${this.#type} description`; }
    get parameters() { return { ...PARAMETERS, title: this.#type }; }
    get skills() { return [{ name: this.#type }]; }
    async execute(args: unknown) { return { args, result: this.#result }; }
  }
  /** The same, as a connector reads it, also after it has copied the tool. */
  const said = (type: Kind) => ({
    type, name: `${type} name`, toolName: `${type} tool`, description: `${type} description`,
    parameters: { type: "object", title: type }, skills: [{ name: type }],
  });
  const args = { commands: ["ls"] };

  it.each(["function", "shell", "sandbox_execution"] as const)("runs a %s tool with its own method", async (type) => {
    const { tool } = await handedOver(new Tool(type, "done") as unknown as LlmTool);
    expect(await tool.execute(args)).toEqual({ args, result: "done" });
    expect({ ...tool }).toEqual({ ...said(type), execute: expect.any(Function), finishAnswer: expect.any(Function) });
  });

  it("runs a tool that is a function with the fields on it", async () => {
    const made = Object.defineProperty(Object.assign(() => {}, { description: "d", parameters: PARAMETERS, execute: async () => "done" }), "name", { value: "made" });
    const { tool } = await handedOver(made as unknown as LlmTool);
    expect({ ...tool }).toMatchObject({ name: "made", description: "d", parameters: PARAMETERS });
    expect(tool.finishAnswer!(await tool.execute({})).answer).toEqual([{ type: "text", text: '"done"' }]);
  });

  it.each([["states its forms", FORMS], ["states no forms", undefined]])("runs a tool that answers with parts for an adapter that %s", async (_which, toolAnswerInput) => {
    class Parts extends Tool {
      override async execute(given: unknown) { return [text(), (await super.execute(given)).result] as never; }
    }
    const made = toolThatAnswersWithParts(new Parts("function", picture()) as unknown as Parameters<typeof toolThatAnswersWithParts>[0]);
    const { tool } = await handedOver(made, { toolAnswerInput });
    expect({ ...tool }).toMatchObject(said("function"));
    const result = await tool.execute(args);
    if (toolAnswerInput) expect(tool.finishAnswer!(result)).toEqual({ answer: [text(), picture()], message: [] });
    else expect(result).toBe("Read this\nThis model cannot open a.png (image/png).");
  });
});
