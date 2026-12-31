/**
 * Core finishes the answer of a tool for the connector (cinatra#7758): the connector
 * runs the tool, hands the tool and its result back and sends the parts it gets.
 */
import type {
  LlmCallHost,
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
 * What core gives beside the input of one call: the second argument of `generate` and
 * `stream`, or none for an adapter that states no file forms. It is no field of the input
 * or of a tool, so neither is copied or changed for it.
 */
export function hostArgumentsOf(adapter: Pick<LlmProviderAdapter, "toolAnswerInput">): [] | [LlmCallHost] {
  return adapter.toolAnswerInput ? [{ finishToolAnswer }] : [];
}
