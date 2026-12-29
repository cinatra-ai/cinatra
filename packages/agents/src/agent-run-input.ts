import { startAtInputRefusal } from "./later-start";
import { startKeyInputRefusal } from "./run-start-creation-preflight";
import { AGENT_RUN_TIMEOUT_MAX_SECONDS } from "./wayflow-url";

/** What a caller of `agent_run` passes. */
export type AgentRunInput = {
  templateId?: string;
  packageName?: string;
  inputParams?: string;
  timeoutSeconds?: number;
  idempotencyKey?: string;
  startAt?: string;
};

/**
 * Every rule of an `agent_run` input that needs no store read: the refusal, or the
 * parsed inputs. `agent_run` asks it first, and a caller with a list of starts asks
 * it for the whole list before the first one (cinatra#6834).
 */
export function readAgentRunInput(
  input: AgentRunInput,
  userId: string | null | undefined,
): { error: string } | { inputParams: Record<string, unknown> } {
  const { templateId, packageName, inputParams, timeoutSeconds, idempotencyKey, startAt } = input;

  // XOR templateId/packageName. Either identifies the
  // same template, but accepting both silently risks running the wrong agent
  // if they disagree, and lets clients learn a sloppy contract if they agree.
  const hasTemplateId = typeof templateId === "string" && templateId.length > 0;
  const hasPackageName = typeof packageName === "string" && packageName.length > 0;
  if (hasTemplateId === hasPackageName) {
    return { error: "Pass exactly one of templateId or packageName to agent_run." };
  }
  // The optional start key (./run-start-creation-preflight) and start time (./later-start).
  const badInput = startKeyInputRefusal(idempotencyKey) ?? startAtInputRefusal(startAt, userId);
  if (badInput) return badInput;

  let inputParamsParsed: Record<string, unknown> = {};
  if (inputParams && typeof inputParams === "string") {
    try {
      inputParamsParsed = JSON.parse(inputParams) as Record<string, unknown>;
    } catch {
      return { error: "inputParams must be a valid JSON string." };
    }
  }

  // 24h matches the wayflow batch-LLM SLA ceiling (docker/wayflow/agent_loader.py).
  if (
    timeoutSeconds !== undefined &&
    (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > AGENT_RUN_TIMEOUT_MAX_SECONDS)
  ) {
    return { error: `timeoutSeconds must be an integer between 1 and ${AGENT_RUN_TIMEOUT_MAX_SECONDS} (24h).` };
  }
  return { inputParams: inputParamsParsed };
}
