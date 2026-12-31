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

/** The very same input for an adapter that states no file forms: it keeps its own way. */
export function withFinishToolAnswer<I extends object>(
  adapter: Pick<LlmProviderAdapter, "toolAnswerInput">,
  input: I,
): I {
  return adapter.toolAnswerInput ? { ...input, finishToolAnswer } : input;
}
