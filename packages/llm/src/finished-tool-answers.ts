/**
 * The answer of a tool, finished by core for the model that asked (cinatra#7758).
 *
 * Every call of an adapter passes `withFinishedToolAnswers`. It gives each tool that
 * the application runs a `finishAnswer`: the connector hands it the result and gets
 * the parts to send. An adapter that states no file forms keeps its own way.
 */
import type {
  LlmFunctionTool,
  LlmProviderAdapter,
  LlmTool,
  LlmToolAnswerPart,
  PreparedLlmToolAnswer,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import {
  cutLlmToolAnswerText,
  llmToolAnswerText,
  prepareLlmToolAnswer,
} from "@cinatra-ai/sdk-extensions/llm-provider-contract";

/** Only core can name this key, so no other tool can say that it answers with parts. */
const ANSWERS_WITH_PARTS = Symbol("answers-with-parts");

/** A copy of a tool. It runs the tool itself, so a method of a class keeps its object. */
function copyOf<T extends LlmTool & { execute: unknown }>(tool: T): T {
  return { ...tool, execute: (tool.execute as (...args: unknown[]) => unknown).bind(tool) };
}

/** A tool of core whose result is a list of parts. The answer of every other tool is
 *  a plain answer, also when it looks like such a list.
 *  @internal Only tests use it until the reader of picked items is here (cinatra#5957). */
export function toolThatAnswersWithParts(
  tool: Omit<LlmFunctionTool, "execute"> & {
    execute: (args: Record<string, unknown>) => Promise<LlmToolAnswerPart[]>;
  },
): LlmFunctionTool {
  return Object.assign(copyOf(tool as LlmFunctionTool), { [ANSWERS_WITH_PARTS]: true });
}

const oneText = (text: string): PreparedLlmToolAnswer => ({ answer: [{ type: "text", text }], message: [] });

function withFinishedAnswer(tool: LlmTool, forms: unknown, modelId: string): LlmTool {
  // The shell and the sandbox: the connector hands over a text it has already made.
  if (tool.type === "shell" || tool.type === "sandbox_execution") {
    if (!forms) return tool;
    return { ...copyOf(tool), finishAnswer: (value) => oneText(typeof value === "string" ? cutLlmToolAnswerText(value) : llmToolAnswerText(value)) };
  }
  if (tool.type !== undefined && tool.type !== "function") return tool;
  if (!(ANSWERS_WITH_PARTS in tool)) {
    return forms ? { ...copyOf(tool), finishAnswer: (value) => oneText(llmToolAnswerText(value)) } : tool;
  }
  const finish = (value: unknown) => prepareLlmToolAnswer(value as LlmToolAnswerPart[], forms, modelId);
  if (forms) return { ...copyOf(tool), finishAnswer: finish };
  // No forms are stated: the text, and a note for each file.
  return {
    ...tool,
    execute: async (args) =>
      finish(await tool.execute(args)).answer.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
  };
}

/** The same input when nothing changes for it. */
export function withFinishedToolAnswers<I extends { tools?: LlmTool[]; model?: string }>(
  adapter: Pick<LlmProviderAdapter, "toolAnswerInput" | "defaultModel">,
  input: I,
): I {
  if (!input?.tools?.length) return input;
  const modelId = input.model || adapter.defaultModel;
  const tools = input.tools.map((tool) => withFinishedAnswer(tool, adapter.toolAnswerInput, modelId));
  return tools.every((tool, index) => tool === input.tools![index]) ? input : { ...input, tools };
}
