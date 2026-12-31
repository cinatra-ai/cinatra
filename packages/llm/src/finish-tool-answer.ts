/**
 * Core finishes the answer of a tool for the connector (cinatra#7758): the connector
 * runs the tool, hands the tool and its result back and sends the parts it gets.
 *
 * The function goes with the call, never on a tool: a tool may be an object of a class,
 * so it stays the very object that the caller made.
 */
import type {
  LlmFinishToolAnswer,
  LlmProviderAdapter,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { cutLlmToolAnswerText, llmToolAnswerText } from "@cinatra-ai/sdk-extensions/llm-provider-contract";

const finishToolAnswer: LlmFinishToolAnswer = (tool, result) => {
  // For the shell and the sandbox a connector hands over the text it made of the result.
  const isMadeText = (tool.type === "shell" || tool.type === "sandbox_execution") && typeof result === "string";
  const text = isMadeText ? cutLlmToolAnswerText(result) : llmToolAnswerText(result);
  return { answer: [{ type: "text", text }], message: [] };
};

/**
 * The input of the caller with the fields that core adds to one call. The input may be an
 * object of a class: a spread would lose what its prototype gives and what is not
 * enumerable. Here each of these fields still reads as on the input: a getter runs only
 * when the connector reads it, and getters and methods run on the input itself. A function
 * that is a field of the input's own stays the very same function. What a connector writes
 * stays with the call; the input of the caller is not changed.
 */
export function withCallFields<I extends object>(input: I, added: Partial<I>): I {
  const call = Object.create(Object.getPrototypeOf(input), Object.getOwnPropertyDescriptors(added)) as I;
  const read = (key: PropertyKey): unknown => {
    const value: unknown = Reflect.get(input, key);
    if (typeof value !== "function" || Object.hasOwn(input, key)) return value;
    return (...given: unknown[]): unknown => Reflect.apply(value, input, given);
  };
  for (let from: object | null = input; from && from !== Object.prototype; from = Object.getPrototypeOf(from)) {
    for (const key of Reflect.ownKeys(from)) {
      const isOfItsClass = key === "constructor" && from !== input;
      if (isOfItsClass || Object.hasOwn(call, key)) continue;
      const field = Reflect.getOwnPropertyDescriptor(from, key);
      const isValue = field !== undefined && "value" in field;
      Object.defineProperty(call, key, {
        configurable: true,
        enumerable: from === input && field?.enumerable === true,
        ...(isValue
          ? { value: read(key), writable: true }
          : {
              get: () => read(key),
              set: (value: unknown) => void Object.defineProperty(call, key, { value, writable: true }),
            }),
      });
    }
  }
  return call;
}

/**
 * The very same input for an adapter that states no file forms: it keeps its own way. Only
 * core sets the function: one that a caller brings never reaches an adapter.
 */
export function withFinishToolAnswer<I extends { finishToolAnswer?: LlmFinishToolAnswer }>(
  adapter: Pick<LlmProviderAdapter, "toolAnswerInput">,
  input: I,
): I {
  const ofCore = adapter.toolAnswerInput ? finishToolAnswer : undefined;
  if (!ofCore && !("finishToolAnswer" in input)) return input;
  return withCallFields<I>(input, { finishToolAnswer: ofCore } as Partial<I>);
}
