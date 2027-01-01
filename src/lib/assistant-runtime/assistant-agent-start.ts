import "server-only";

// ---------------------------------------------------------------------------
// WHICH ASSISTANT MAY START WHICH AGENT (cinatra#7915): the one decision.
//
// It stands BESIDE the check of the person
// (`packages/agents/src/agent-start-access.ts`), not in its place: a start in a
// chat needs both, a start on a page without a chat asks only for the person.
//
// The answer is a CODE. The page that asks draws the words; only a tool of a
// chat gets a sentence, because there the assistant passes it on.
//
//   the assistant's model works without tools, or none is set up → cannot_run_agents
//   `allowedTools` names tools, none of them starts agents       → cannot_run_agents
//   `allowedAgents` names agents, this one is not among them     → cannot_run_this_agent
//   otherwise                                                    → yes
//
// The reads are lazy: every start loads this module, and only a start in a chat
// reads an assistant.
// ---------------------------------------------------------------------------

import type { AssistantConfig } from "@/lib/assistant-config";
import type { AssistantDeliveryKind } from "@/lib/assistant-registry-reader";
import { BUILT_IN_ASSISTANT, isAllowedByList } from "./ports";

export type AssistantAgentStartAnswer = "yes" | "cannot_run_agents" | "cannot_run_this_agent";

/** The tools that start an agent: the chat page's and the website chat window's. */
export const AGENT_START_TOOLS = ["agent_run", "agent_named_start"] as const;

type StartingAssistant = Pick<AssistantConfig, "allowedTools" | "allowedAgents" | "modelPrefs"> & {
  name: string;
  delivery: AssistantDeliveryKind;
};

/** The assistant a turn or a page names, or null when it cannot be read. */
async function readStartingAssistant(assistant: string): Promise<StartingAssistant | null> {
  if (assistant === BUILT_IN_ASSISTANT) {
    const { getCinatraAssistantRuntimeConfig } = await import("./cinatra-assistant-config");
    const { allowedTools, allowedAgents, modelPrefs } = await getCinatraAssistantRuntimeConfig();
    return { name: "Cinatra", delivery: "host-runtime", allowedTools, allowedAgents, modelPrefs };
  }
  const { readAssistantDeclarationByPrincipalId } = await import("@/lib/assistant-registry-reader");
  const declared = await readAssistantDeclarationByPrincipalId(assistant);
  if (!declared?.assistantConfig) return null;
  const { safeParseAssistantConfig } = await import("@/lib/assistant-config");
  const parsed = safeParseAssistantConfig(declared.assistantConfig);
  if (!parsed.ok) return null;
  const { allowedTools, allowedAgents, modelPrefs } = parsed.config;
  return { name: declared.name ?? "This assistant", delivery: declared.delivery, allowedTools, allowedAgents, modelPrefs };
}

/**
 * May this assistant start this agent? `assistant` is the assistant's principal
 * id, or `BUILT_IN_ASSISTANT`. An assistant without a model of its own is asked
 * with the installation's default model, read now, as its turn reads it. An
 * assistant that answers through an outside service has no model here: its
 * declaration alone decides. An assistant that cannot be read runs no agents.
 */
export async function mayAssistantStartAgent(
  assistant: string,
  agent: { packageName?: string | null },
): Promise<{ answer: AssistantAgentStartAnswer; assistantName: string }> {
  const found = await readStartingAssistant(assistant).catch(() => null);
  if (!found) return { answer: "cannot_run_agents", assistantName: "This assistant" };
  const answer = (value: AssistantAgentStartAnswer) => ({ answer: value, assistantName: found.name });
  if (!AGENT_START_TOOLS.some((tool) => isAllowedByList(tool, found.allowedTools))) {
    return answer("cannot_run_agents");
  }
  if (found.delivery === "host-runtime") {
    const { assistantTurnHasTools } = await import("./runtime");
    // A model that cannot be read is no model.
    if (!(await assistantTurnHasTools(found.modelPrefs).catch(() => false))) {
      return answer("cannot_run_agents");
    }
  }
  if (!isAllowedByList(agent.packageName ?? "", found.allowedAgents)) {
    return answer("cannot_run_this_agent");
  }
  return answer("yes");
}

/** The part of the request frame this check reads. */
type TurnFrame = { delegatedActor?: { delegation: string; assistant?: string } | null };

/** A refused start, as a tool of a chat answers it. */
export type AssistantAgentStartRefusal = {
  code: "ASSISTANT_CANNOT_RUN_AGENTS" | "ASSISTANT_CANNOT_RUN_THIS_AGENT";
  error: string;
};

/**
 * Ask for a start from a tool call: `null` when it may go on. Only a chat has an
 * assistant to ask about (the chat page and the website chat window); every
 * other call goes on. The assistant is the one the server signed into the token
 * of the turn, never an argument of the tool; a chat turn that names none starts
 * nothing.
 */
export async function refuseAssistantAgentStart(
  frame: TurnFrame | undefined,
  agent: { name: string; packageName?: string | null },
): Promise<AssistantAgentStartRefusal | null> {
  const turn = frame?.delegatedActor;
  if (turn?.delegation !== "chat" && turn?.delegation !== "public_site_widget") return null;
  const { answer, assistantName } = turn.assistant
    ? await mayAssistantStartAgent(turn.assistant, agent)
    : { answer: "cannot_run_agents" as const, assistantName: "This assistant" };
  if (answer === "yes") return null;
  return answer === "cannot_run_agents"
    ? {
        code: "ASSISTANT_CANNOT_RUN_AGENTS",
        error: `${assistantName} cannot run agents, so it cannot run ${agent.name}. Nothing was started.`,
      }
    : {
        code: "ASSISTANT_CANNOT_RUN_THIS_AGENT",
        error: `${assistantName} cannot run ${agent.name}. Nothing was started.`,
      };
}
