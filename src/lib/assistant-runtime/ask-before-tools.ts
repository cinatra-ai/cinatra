import type { LlmTool } from "@cinatra-ai/llm";

import type { SurfaceExecutionBinding } from "@/lib/execution/surface-execution-session";

/**
 * Let each tool that this process runs ask first (cinatra#7964).
 *
 * A process can stand still for longer than its answer is held for it. When it
 * wakes up, another answer can have the place, and the next renewal comes too late
 * to stop a tool that is about to start. `ask` throws when the answer has to end;
 * then the tool does not start. Else its result is called when the tool has ended.
 *
 * NOT COVERED: a tool that the provider calls by itself (`type: "mcp"`). It does
 * not start in this process.
 */
export function askBeforeTools(
  ask: () => Promise<() => void>,
  offered: { tools: LlmTool[]; binding: SurfaceExecutionBinding },
): { tools: LlmTool[]; binding: SurfaceExecutionBinding } {
  const asking =
    <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      const ended = await ask();
      try {
        return await run(...args);
      } finally {
        ended();
      }
    };
  const { executionExecutor } = offered.binding;
  return {
    tools: offered.tools.map((tool) =>
      "execute" in tool ? ({ ...tool, execute: asking(tool.execute as (...args: unknown[]) => Promise<unknown>) } as LlmTool) : tool,
    ),
    binding: executionExecutor
      ? { ...offered.binding, executionExecutor: asking(executionExecutor) }
      : offered.binding,
  };
}
