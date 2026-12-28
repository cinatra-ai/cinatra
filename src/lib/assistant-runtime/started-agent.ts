import "server-only";
/**
 * What our tool server did for an answer is shown with that answer (cinatra#7964):
 * an agent that it started, and every other tool that ran.
 *
 * The provider calls most tools by itself and reports them only after its step. When
 * the answer ends in the meantime, for example by "Stop", it never hears that the
 * agent runs, and the conversation would show nothing of it. But this server carried
 * out the call, and the token of the call names the answer. So the server waits for
 * the end of the answer and adds the agent, if the answer does not name it itself.
 * Nothing waits for this: no reply, and no place in the conversation.
 *
 * LIMIT: when this server ends before the answer does, the agent is not added.
 *
 * Another tool is noted in the row at once, by its name and whether it failed. The
 * reader of the conversation adds it when the answer does not name it (`showRanTools`).
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { changeEndedAnswer, noteRanTool } from "@/lib/assistant-answer-store";
import { extractAgentRunIdFromResult, isRunStartToolName } from "@/lib/assistant-runtime/ag-ui-sink-adapter";
import { isHiddenTool } from "@/lib/assistant-runtime/runtime";

type Content = Record<string, unknown>;

const LOOK_EVERY_MS = 1_000;
/** As long as the token of an answer is valid. */
const LONGEST_ANSWER_MS = 30 * 60_000;

const listOf = (value: unknown): Content[] => (Array.isArray(value) ? value : []);

/** The content of an answer with the agent, or null when it names the agent already. */
export function withStartedAgent(content: Content | null, tool: string, agentRunId: string): Content | null {
  const dataParts = listOf(content?.dataParts);
  if (dataParts.some((part) => part.kind === "agent_run" && part.runId === agentRunId)) return null;
  const parts = listOf(content?.parts);
  // The call is there without its result when this server ran the tool for the provider.
  const open = parts.findLast((part) =>
    part.type === "tool_call" && part.name === tool && !parts.some((other) => other.type === "tool_result" && other.id === part.id));
  const id = open?.id ?? `started-${agentRunId}`;
  const added: Content = {
    ...(content ?? { format: "assistant-turn-v1", role: "assistant", content: "" }),
    parts: [...parts, ...(open ? [] : [{ type: "tool_call", id, name: tool }]), { type: "tool_result", id, name: tool }],
    dataParts: [...dataParts, { kind: "agent_run", toolCallId: id, runId: agentRunId }],
  };
  // These lists have one entry for each data part.
  for (const key of ["dataPartSlots", "dataPartProvenance"]) {
    if (Array.isArray(content?.[key])) added[key] = [...content[key], null];
  }
  return added;
}

const startedRunOf = (tool: string, result: unknown): string | null | undefined =>
  isRunStartToolName(tool)
    ? listOf((result as Content | null | undefined)?.content)
        .map((part) => extractAgentRunIdFromResult(part.text))
        .find((id) => id !== null)
    : null;

/**
 * Call it at the end of each tool that an answer called, with its result.
 * `declaredHidden`: what the registration says about a step in the chat.
 */
export async function keepWhatRan(
  answerRunId: string,
  tool: string,
  result: unknown,
  declaredHidden: boolean | null = null,
): Promise<void> {
  if (startedRunOf(tool, result)) return keepStartedAgent(answerRunId, tool, result);
  if (isHiddenTool(tool, new Map([[tool, { label: null, hidden: declaredHidden }]]))) return;
  const failed = (result as Content | null | undefined)?.isError === true;
  await noteRanTool(answerRunId, { id: `ran-${randomUUID()}`, name: tool, ...(failed ? { failed } : {}) });
}

/** The agent that a tool started, if it did. Never rejects. */
export async function keepStartedAgent(answerRunId: string, tool: string, result: unknown): Promise<void> {
  const agentRunId = startedRunOf(tool, result);
  if (!agentRunId) return;
  const until = Date.now() + LONGEST_ANSWER_MS;
  for (;;) {
    const kept = await changeEndedAnswer(answerRunId, (content) => withStartedAgent(content, tool, agentRunId)).catch((err) => {
      console.error(`[started-agent] agent ${agentRunId} is not yet kept with the answer of run ${answerRunId}:`, err instanceof Error ? err.message : err);
      return false;
    });
    if (kept || Date.now() > until) return;
    await delay(LOOK_EVERY_MS, undefined, { ref: false });
  }
}
