// Core finishes the answer of a tool for the connector (cinatra#7758). Each call goes
// through the wrapper that every adapter of the registry gets.
// red-first-pin: for generate changes nothing for a connector that states no file forms
// red-first-pin: for stream changes nothing for a connector that states no file forms
// red-first-pin: for generate hands an input of a class to a connector that states none with every field
// red-first-pin: for generate without file forms neither reads nor changes a function tool before the connector has the tools
// red-first-pin: for generate without file forms neither reads nor changes a frozen tool before the connector has the tools
// red-first-pin: for generate without file forms neither reads nor changes a search before the connector has the tools
// red-first-pin: for generate without file forms neither reads nor changes a shell before the connector has the tools
// red-first-pin: for stream without file forms neither reads nor changes a function tool before the connector has the tools
// red-first-pin: for stream without file forms neither reads nor changes a frozen tool before the connector has the tools
// red-first-pin: for stream without file forms neither reads nor changes a search before the connector has the tools
// red-first-pin: for stream without file forms neither reads nor changes a shell before the connector has the tools
// red-first-pin: for generate runs a getter at each read and not before, on the input: of the input's own, without file forms
// red-first-pin: for generate runs a getter at each read and not before, on the input: of the input's class, without file forms
// red-first-pin: generateWithFileInput takes no tools and gets the input of the caller
// red-first-pin: generateFromMediaFile takes no tools and gets the input of the caller
import { describe, expect, it, vi } from "vitest";

import type {
  LlmFinishToolAnswer,
  LlmProviderAdapter,
  LlmTool,
  LlmUsageData,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { meterLlmProviderAdapter } from "../usage-metering";

const FORMS = { rules: [{ modelPrefixes: ["m-"], answerMimeTypes: ["image/png"], maxBytes: 10 }] };
const ROADS = ["generate", "stream"] as const;
type Road = (typeof ROADS)[number];
const NO_TOOLS = ["generateWithFileInput", "generateFromMediaFile"] as const;
type Input = Record<string, unknown> & { tools: LlmTool[]; finishToolAnswer?: LlmFinishToolAnswer };

/** The fields that core may set on a call; every other one is the caller's. */
const OF_CORE = ["finishToolAnswer", "onUsageData"];
/** A text of counted numbers of this length, so that a cut shows which part it kept. */
const long = (length: number) => Array.from({ length: Math.ceil(length / 7) }, (_none, at) => String(at).padStart(6, "0")).join(" ").padEnd(length, "-").slice(0, length);
const textAnswer = (text: string) => ({ answer: [{ type: "text", text }], message: [] });
/** The answer of core for each kind of result. The text of a connector stays as it is for the shell and the sandbox. */
const RESULTS: [result: () => unknown, text: string][] = [
  [() => "a", '"a"'],
  [() => 1, "1"],
  [() => false, "false"],
  [() => null, "null"],
  [() => ({ a: { b: 1 } }), '{"a":{"b":1}}'],
  [() => [{ stdout: "out" }], '[{"stdout":"out"}]'],
  [() => undefined, "The tool's answer could not be read."],
];
function expectAnswersOfCore(finish: LlmFinishToolAnswer, tool: LlmTool) {
  const isMadeText = tool.type === "shell" || tool.type === "sandbox_execution";
  for (const [make, text] of RESULTS) {
    const result = make();
    expect(finished(finish, tool, result)).toEqual(textAnswer(isMadeText && typeof result === "string" ? result : text));
  }
}
/** Finishes an answer and checks that the tool and its result are what they were. */
function finished(finish: LlmFinishToolAnswer, tool: LlmTool, result: unknown) {
  const before = stateOf([tool, result]);
  const answer = finish(tool, result);
  sameState(before, stateOf([tool, result]));
  return answer;
}
/** The tool behind each watched one, so that the checks below leave no trace on it. */
const behind = new WeakMap<object, object>();

const isNative = (of: unknown) => typeof of !== "function" || Function.prototype.toString.call(of).includes("[native code]");

/** Every field in an object, in its class and in all that it holds: its place, its flags and the very value. */
function stateOf(root: object): Map<string, unknown> {
  const state = new Map<string, unknown>();
  const visited = new Set<object>();
  const visit = (value: unknown, place: string) => {
    if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
    const from = behind.get(value) ?? value;
    if (visited.has(from)) return;
    visited.add(from);
    state.set(`${place} takes new fields`, Object.isExtensible(from));
    const prototype = Object.getPrototypeOf(from);
    state.set(`${place} prototype`, prototype);
    // The fields that a class of the test gives count too; those of the language stay out.
    if (prototype && !isNative(prototype.constructor)) visit(prototype, `${place} (class)`);
    for (const key of Reflect.ownKeys(from)) {
      const field = Reflect.getOwnPropertyDescriptor(from, key)!;
      for (const [part, given] of Object.entries(field)) {
        state.set(`${place}.${String(key)} ${part}`, given);
        visit(given, `${place}.${String(key)} ${part}`);
      }
    }
  };
  visit(root, "input");
  return state;
}

function sameState(before: Map<string, unknown>, now: Map<string, unknown>): void {
  expect([...now.keys()]).toEqual([...before.keys()]);
  for (const [place, value] of before) expect(now.get(place), place).toBe(value);
}

/** The names that an input has of its own or by its class, without those that every object has. */
function namesOf(input: object): Set<PropertyKey> {
  const names = new Set<PropertyKey>(Reflect.ownKeys(input));
  for (let from = Object.getPrototypeOf(input); from && from !== Object.prototype; from = Object.getPrototypeOf(from)) {
    for (const key of Reflect.ownKeys(from)) if (key !== "constructor") names.add(key);
  }
  return names;
}

/** What a read gives, an error included. */
function readOf(from: object, name: PropertyKey): unknown {
  try {
    return Reflect.get(from, name);
  } catch (error) {
    return String(error);
  }
}

/** The function that core gives a call whose caller brings nothing. It is one for all calls. */
async function functionOfCore(road: Road): Promise<unknown> {
  let given: unknown;
  const adapter = { provider: "test", defaultModel: "m-1", toolAnswerInput: FORMS, [road]: async (call: Input) => void (given = call.finishToolAnswer) };
  await (meterLlmProviderAdapter(adapter as unknown as LlmProviderAdapter)[road] as (input: unknown) => Promise<unknown>)({});
  return given;
}

/**
 * What the adapter is called with. Every call also checks here, while the adapter has the
 * input and once more after the call, that the input of the caller and all that it holds are
 * what they were, and that the adapter sees each own field as the same value, listed as before.
 * The function to finish answers is the one of core, or none, at each of the two moments.
 */
async function seenBy(road: Road | (typeof NO_TOOLS)[number], input: Input, toolAnswerInput: unknown, during?: (given: Input) => void): Promise<Input> {
  const seen: Input[] = [];
  const before = stateOf(input);
  const fields = Object.entries(Object.getOwnPropertyDescriptors(input)).filter(([key]) => !OF_CORE.includes(key));
  const hasFunction = toolAnswerInput !== undefined && (ROADS as readonly string[]).includes(road);
  const ofCore = hasFunction ? await functionOfCore(road as Road) : undefined;
  const names = namesOf(input);
  const check = (given: Input) => {
    // A fixed value, so that each read gives the function that is checked here.
    const finish = Object.getOwnPropertyDescriptor(given, "finishToolAnswer");
    expect(typeof finish?.value).toBe(hasFunction ? "function" : "undefined");
    expect(finish?.get).toBeUndefined();
    expect(given.finishToolAnswer).toBe(finish?.value);
    // The very function of core, so nothing that the caller brought can be behind it.
    expect(finish?.value).toBe(ofCore);
    if (hasFunction) {
      expectAnswersOfCore(finish!.value, plain(1));
      expectAnswersOfCore(finish!.value, { type: "shell", skills: [], execute: async () => [] });
      // Also for the very tools of this call.
      for (const tool of input.tools) expectAnswersOfCore(finish!.value, (behind.get(tool) as LlmTool | undefined) ?? tool);
    }
    sameState(before, stateOf(input));
    for (const name of names) {
      if (OF_CORE.includes(String(name))) continue;
      const [ofCall, ofInput] = [readOf(given, name), readOf(input, name)];
      // A method of the class runs on the input through a function of the call.
      if (typeof ofInput === "function" && !Object.hasOwn(input, name)) expect(ofCall, String(name)).toBeTypeOf("function");
      else expect(ofCall, String(name)).toBe(ofInput);
    }
    // No field is new but the ones that core sets here, listed or not.
    const set = [...(hasFunction ? ["finishToolAnswer"] : []), ...(road === "stream" ? ["onUsageData"] : [])];
    expect(Reflect.ownKeys(given).filter((key) => !names.has(key) && !set.includes(String(key)))).toEqual([]);
    expect(Object.getPrototypeOf(given)).toBe(Object.getPrototypeOf(input));
    expect(Object.keys(given).filter((key) => !OF_CORE.includes(key))).toEqual(
      fields.filter(([, field]) => field.enumerable).map(([key]) => key),
    );
  };
  const take = async (given: Input) => {
    seen.push(given);
    check(given);
    during?.(given);
  };
  const adapter = { provider: "test", defaultModel: "m-1", [road]: take, toolAnswerInput };
  const metered = meterLlmProviderAdapter(adapter as unknown as LlmProviderAdapter);
  await (metered[road] as unknown as typeof take)(input);
  expect(seen).toHaveLength(1);
  check(seen[0]);
  return seen[0];
}

/** The same tool, with a list of all that is done to it: each read, write, removal and listing. */
function watched(tool: LlmTool): { tool: LlmTool; seen: string[] } {
  const seen: string[] = [];
  const everyTrap = new Proxy({} as ProxyHandler<LlmTool>, {
    get: (_none, trap: keyof typeof Reflect) => (target: LlmTool, ...rest: unknown[]) => {
      seen.push([trap, ...(typeof rest[0] === "string" ? [rest[0]] : [])].join(" "));
      // A getter runs on the tool itself, which may have private fields.
      const given = trap === "get" ? rest.slice(0, 1) : rest;
      return (Reflect[trap] as (...all: unknown[]) => unknown)(target, ...given);
    },
  });
  const proxy = new Proxy(tool, everyTrap);
  behind.set(proxy, tool);
  return { tool: proxy, seen };
}

/** An input as an object of a class: what the adapter reads is not a field of its own. */
class InputOfClass {
  readonly #text = "from a private field";
  reduced: unknown[] = [];
  /** What was reported: private, so a report is no change that the check in seenBy sees. */
  readonly #usage: unknown[] = [];
  readonly tools: LlmTool[];
  readonly onOwn = () => this.#text;
  constructor(tools: LlmTool[]) {
    this.tools = tools;
    Object.defineProperty(this, "logLabel", { value: "not enumerable", enumerable: false });
  }
  get prompt() { return this.#text; }
  get system() { return `system ${this.#text}`; }
  get maxSteps(): number { throw new Error("read too early"); }
  static {
    // A method is run as one, whatever its own fields are, and none of them is read before.
    const get = () => { throw new Error("read too early"); };
    Object.defineProperties(this.prototype.onToolsReduced, { bind: { get }, call: { get }, apply: { get }, name: { get }, length: { get } });
  }
  onToolsReduced(...all: unknown[]) { this.reduced.push(this.#text, ...all); return this.reduced; }
  onUsageData(usage: object) { this.#usage.push(this.#text, usage, { ...usage }); }
  get usage() { return this.#usage; }
}

/** Runs the first tool as a connector does: `execute`, then the function of the call. */
async function answerOf(road: Road, tool: LlmTool) {
  const given = await seenBy(road, { tools: [tool] }, FORMS);
  const ran = given.tools[0] as Extract<LlmTool, { name: string }>;
  expect(given.finishToolAnswer).toBeTypeOf("function");
  return finished(given.finishToolAnswer!, ran, await ran.execute({}));
}

const plain = (value: unknown): LlmTool => ({
  name: "plain",
  description: "",
  parameters: { type: "object" },
  execute: async () => value,
});

describe.each(ROADS)("the answer of a tool, finished by core for %s", (road) => {
  it("leaves each tool the same object, and gives the call the function and nothing else", async () => {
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
    expect(frozen).toStrictEqual({ ...plain(1), execute: (frozen as { execute: unknown }).execute });
    expect(search).toStrictEqual({ type: "web_search" });
    expect(given.signal).toBe(signal);
    // The call gains the function, on the stream road beside the usage report, and nothing else.
    const added = road === "stream" ? { onUsageData: expect.any(Function) } : {};
    expect(given).toStrictEqual({ tools, signal, model: "m-2", maxSteps: 3, finishToolAnswer: expect.any(Function), ...added });
    // The input of the caller stays as it was: it may go to another adapter next.
    expect(Object.keys(input)).toEqual(["tools", "signal", "model", "maxSteps"]);
    expect(await answerOf(road, ofClass)).toEqual({ answer: [{ type: "text", text: '{"done":true}' }], message: [] });
  });

  describe.each([
    ["with file forms", FORMS],
    ["without file forms", undefined],
  ])("%s", (_forms, forms) => {
    it.each<[string, () => LlmTool]>([
      ["a function tool", () => plain({ a: 1 })],
      ["a frozen tool", () => Object.freeze(plain(1))],
      ["a search", () => ({ type: "web_search" })],
      ["a shell", () => ({ type: "shell", skills: [], execute: async () => [] })],
    ])("neither reads nor changes %s before the connector has the tools", async (_what, make) => {
      const { tool, seen } = watched(make());
      const given = await seenBy(road, { tools: [tool] }, forms);
      expect(seen).toEqual([]);
      // The list does record what is done to the tool.
      void given.tools[0].type;
      Reflect.deleteProperty(given.tools[0], "none");
      expect(seen).toEqual(["get type", "deleteProperty none"]);
    });
  });

  it.each([
    ["that states its file forms", FORMS],
    ["that states none", undefined],
  ])("hands an input of a class to a connector %s with every field", async (_which, forms) => {
    const tools = [plain(1)];
    const input = new InputOfClass(tools);
    const given = await seenBy(road, input as unknown as Input, forms);
    expect(given.prompt).toBe("from a private field");
    expect(given.system).toBe("system from a private field");
    expect(given.tools).toBe(tools);
    expect(given.logLabel).toBe("not enumerable");
    expect(given).toBeInstanceOf(InputOfClass);
    expect(given.constructor).toBe(InputOfClass);
    // A getter runs when the connector reads it, not before.
    expect("maxSteps" in given).toBe(true);
    expect(() => given.maxSteps).toThrow("read too early");
    // A function of its own stays the same one; a method runs on the input.
    expect(given.onOwn).toBe(input.onOwn);
    const less = { less: true };
    expect((given.onToolsReduced as (...all: unknown[]) => unknown)(less, 2)).toBe(input.reduced);
    expect(input.reduced).toEqual(["from a private field", { less: true }, 2]);
    expect(input.reduced[1]).toBe(less);
    expect(typeof given.finishToolAnswer).toBe(forms ? "function" : "undefined");
  });

  it.each([
    ["of the input's own, with file forms", true, FORMS],
    ["of the input's own, without file forms", true, undefined],
    ["of the input's class, with file forms", false, FORMS],
    ["of the input's class, without file forms", false, undefined],
  ])("runs a getter at each read and not before, on the input: %s", async (_which, isOwn, forms) => {
    let reads = 0;
    const prompt = { get(this: unknown) { return `read ${reads += 1} on ${this === input ? "the input" : "another object"}`; }, enumerable: isOwn, configurable: true };
    const input: object = isOwn
      ? Object.defineProperties({ tools: [plain(1)] }, { prompt })
      : Object.assign(Object.create(Object.defineProperties({}, { prompt })), { tools: [plain(1)] });
    let calls = 0;
    const adapter = {
      provider: "test",
      defaultModel: "m-1",
      toolAnswerInput: forms,
      [road]: async (given: Input) => {
        calls += 1;
        expect(reads).toBe(0);
        expect(given.prompt).toBe("read 1 on the input");
        expect(given.prompt).toBe("read 2 on the input");
        expect(Object.keys(given).includes("prompt")).toBe(isOwn);
        expect(typeof given.finishToolAnswer).toBe(forms ? "function" : "undefined");
      },
    };
    await (meterLlmProviderAdapter(adapter as unknown as LlmProviderAdapter)[road] as (input: unknown) => Promise<unknown>)(input);
    expect(calls).toBe(1);
  });

  it("hands over a field of the input's own that is named constructor", async () => {
    const input = { tools: [plain(1)], constructor: "of the caller" } as unknown as Input;
    const given = await seenBy(road, input, FORMS);
    expect(given.finishToolAnswer).toBeTypeOf("function");
    expect(given.constructor).toBe("of the caller");
  });

  it.each<[string, () => object, string[]]>([
    ["of a class", () => new InputOfClass([plain(1)]), ["reduced", "onOwn", "tools"]],
    ["with an own getter", () => ({ tools: [plain(1)], get prompt() { return "from a private field"; }, model: "m-2" }), ["prompt", "model", "tools"]],
  ])("keeps what a connector writes with the call, on a frozen input %s", async (_which, make, listed) => {
    const input = Object.freeze(make()) as Input;
    const given = await seenBy(road, input, FORMS);
    expect(given.finishToolAnswer).toBeTypeOf("function");
    const before = stateOf(input);
    // Each write changes the one field on the call, and nothing else on the call or the input.
    for (const [key, value] of [["prompt", "changed"], ["tools", []]] as const) {
      // All that the call holds or gives apart from this field.
      const others = () => {
        const all = new Map<string, unknown>([
          ["prototype", Object.getPrototypeOf(given)],
          ["takes new fields", Object.isExtensible(given)],
        ]);
        for (const name of Reflect.ownKeys(given)) {
          if (name === key) continue;
          for (const [place, is] of stateOf(Reflect.getOwnPropertyDescriptor(given, name)!)) all.set(`${String(name)} ${place}`, is);
          for (const [place, is] of stateOf([readOf(given, name)])) all.set(`${String(name)} read ${place}`, is);
        }
        return all;
      };
      const othersBefore = others();
      const enumerable = Object.getOwnPropertyDescriptor(given, key)!.enumerable;
      (given as Record<string, unknown>)[key] = value;
      // An ordinary field now, listed as it was before.
      const written = Object.getOwnPropertyDescriptor(given, key)!;
      expect(written).toStrictEqual({ value, writable: true, configurable: true, enumerable });
      expect(written.value).toBe(value);
      sameState(othersBefore, others());
      sameState(before, stateOf(input));
    }
    expect(given.prompt).toBe("changed");
    expect(given.tools).toEqual([]);
    expect(input.prompt).toBe("from a private field");
    expect(input.tools).toHaveLength(1);
    // A connector that copies the call keeps the function and each field that is listed.
    const copy: Record<string, unknown> = { ...given };
    for (const name of ["finishToolAnswer", ...listed]) {
      expect(Object.keys(copy)).toContain(name);
      expect(copy[name], name).toBe(given[name]);
    }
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
    expect(await answerOf(road, plain(long(40_000)))).toEqual({
      answer: [{ type: "text", text: `"${long(40_000)}"` }],
      message: [],
    });
    // Its JSON is 60,000 characters long, which is the limit itself.
    expect(await answerOf(road, plain(long(59_998)))).toEqual(textAnswer(`"${long(59_998)}"`));
    expect(await answerOf(road, plain(long(59_999)))).toEqual(
      textAnswer(`"${long(59_999)}\nThe tool answer was cut. Showing 60000 of 60001 characters.`),
    );
    // The JSON of the text starts with a quotation mark, which counts.
    const text = `"${long(59_999)}\nThe tool answer was cut. Showing 60000 of 70002 characters.`;
    expect(await answerOf(road, plain(long(70_000)))).toEqual({ answer: [{ type: "text", text }], message: [] });
  });

  it.each<[string, LlmTool]>([
    ["shell", { type: "shell", skills: [], execute: async () => [] }],
    ["sandbox", { type: "sandbox_execution", toolName: "sandbox_execute", description: "", execute: async () => [] }],
  ])("sends the text that a connector made for the %s as it is, up to the common limit", async (_which, tool) => {
    const { finishToolAnswer } = await seenBy(road, { tools: [tool] }, FORMS);
    expect(finishToolAnswer).toBeTypeOf("function");
    expect(finished(finishToolAnswer!, tool, '# A "skill"\n')).toEqual({ answer: [{ type: "text", text: '# A "skill"\n' }], message: [] });
    const text = `${long(60_000)}\nThe tool answer was cut. Showing 60000 of 70000 characters.`;
    expect(finished(finishToolAnswer!, tool, long(70_000))).toEqual({ answer: [{ type: "text", text }], message: [] });
    expect(finished(finishToolAnswer!, tool, long(60_000))).toEqual(textAnswer(long(60_000)));
    expect(finished(finishToolAnswer!, tool, long(60_001))).toEqual(
      textAnswer(`${long(60_000)}\nThe tool answer was cut. Showing 60000 of 60001 characters.`),
    );
    // A result that is no text yet becomes its JSON.
    const outputs = [{ stdout: "out", stderr: "", outcome: { type: "exit", exitCode: 0 } }];
    expect(finished(finishToolAnswer!, tool, outputs)).toEqual({
      answer: [{ type: "text", text: '[{"stdout":"out","stderr":"","outcome":{"type":"exit","exitCode":0}}]' }],
      message: [],
    });
  });

  it("changes nothing for a connector that states no file forms", async () => {
    const tool = plain(long(9_000));
    const { execute } = tool as Extract<LlmTool, { name: string }>;
    const tools = [tool];
    const input: Input = { tools, model: "m-2", system: "Be brief" };
    const given = await seenBy(road, input, undefined);
    if (road === "generate") expect(given).toBe(input);
    // The stream road has always added its usage report, and adds nothing else.
    else expect(given).toStrictEqual({ tools, model: "m-2", system: "Be brief", onUsageData: expect.any(Function) });
    expect("finishToolAnswer" in given).toBe(false);
    expect(given.tools).toBe(tools);
    expect(given.tools).toHaveLength(1);
    // The one tool in the list is still the tool of the caller, and nothing in it or in the
    // input has changed: what is compared shares no object with them.
    expect(given.tools[0]).toBe(tool);
    expect(input).toStrictEqual({ tools: [{ ...plain(1), execute }], model: "m-2", system: "Be brief" });
    expect((given.tools[0] as { execute: unknown }).execute).toBe(execute);
    expect(await execute({})).toBe(long(9_000));
    expect(Object.keys(input)).toEqual(["tools", "model", "system"]);
  });

  it.each([
    ["that states its file forms", FORMS],
    ["that states none", undefined],
  ])("never hands a function that the caller brought to a connector %s", async (_which, forms) => {
    const brought = vi.fn<LlmFinishToolAnswer>(() => ({ answer: [{ type: "text", text: "of the caller" }], message: [] }));
    const input: Input = { tools: [plain(1)], finishToolAnswer: brought };
    // Whose function the adapter has is checked in seenBy, during the call and after it.
    await seenBy(road, input, forms);
    expect(input.finishToolAnswer).toBe(brought);
    // Also not one that a getter gives only at a later read.
    let reads = 0;
    const late = { tools: [plain(1)], get finishToolAnswer() { return ++reads === 1 ? undefined : brought; } };
    await seenBy(road, late, forms);
    // Also not one that the class of the input gives, as a method or by a getter.
    class WithMethod { tools = [plain(1)]; finishToolAnswer(...all: Parameters<LlmFinishToolAnswer>) { return brought(...all); } }
    class WithGetter { tools = [plain(1)]; get finishToolAnswer() { return brought; } }
    await seenBy(road, new WithMethod() as unknown as Input, forms);
    await seenBy(road, new WithGetter() as unknown as Input, forms);
    expect(brought).not.toHaveBeenCalled();
  });
});

it.each(NO_TOOLS)("%s takes no tools and gets the input of the caller", async (method) => {
  const input = { system: "Be brief", model: "m-2" } as unknown as Input;
  expect(await seenBy(method, input, FORMS)).toBe(input);
  expect(input).toStrictEqual({ system: "Be brief", model: "m-2" });
});

/** An ordinary input whose own function to report finds the reports on the input it belongs to. */
function ordinary() {
  const reports: unknown[] = [];
  function onUsageData(this: { usage: unknown[] } | undefined, usage: object) {
    this?.usage.push(this === input ? "from a private field" : "not on the input", usage, { ...usage });
  }
  // A function is run as one, whatever fields it has.
  Object.assign(onUsageData, { call: undefined, bind: undefined, apply: undefined });
  const input = { tools: [], get usage() { return reports; }, onUsageData };
  return input;
}

it.each([
  ["of a class, with file forms", () => new InputOfClass([]), FORMS],
  ["of a class, without file forms", () => new InputOfClass([]), undefined],
  ["of its own, with file forms", ordinary, FORMS],
  ["of its own, without file forms", ordinary, undefined],
])("a stream runs the caller's own usage report on the caller's input: %s", async (_which, make, forms) => {
  const input = make();
  const counts = (first: number): Required<LlmUsageData> => ({
    inputTokens: first,
    outputTokens: first + 1,
    cachedInputTokens: first + 2,
    reasoningOutputTokens: first + 3,
    cacheReadInputTokens: first + 4,
    cacheCreationInputTokens: first + 5,
  });
  // Two steps of one stream, each with a report of its own.
  const steps = [counts(1), counts(11)];
  const fresh = [counts(1), counts(11)];
  const areReported = (many: number) => {
    // Each report itself, and what it held when the caller got it.
    expect(input.usage).toStrictEqual(fresh.slice(0, many).flatMap((usage) => ["from a private field", usage, usage]));
    steps.slice(0, many).forEach((usage, at) => expect(input.usage[at * 3 + 1]).toBe(usage));
  };
  // The connector reports while it streams.
  await seenBy("stream", input as unknown as Input, forms, (given) => {
    steps.forEach((usage, at) => {
      // Read for each step, as a connector may do.
      const report = given.onUsageData as undefined | ((usage: unknown) => void);
      expect(report).toBeTypeOf("function");
      expect(() => report!(usage)).not.toThrow();
      // The caller has it at once, not only when the stream has ended.
      areReported(at + 1);
    });
  });
  // And has each once, and unchanged.
  areReported(2);
});
